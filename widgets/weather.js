import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import {addTooltip} from '../lib/tooltip.js';
import {setText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

// WMO weather codes as used by Open-Meteo: [highest code, description, day icon, night icon]
const CONDITIONS = [
    [0, 'Clear', 'weather-clear-symbolic', 'weather-clear-night-symbolic'],
    [2, 'Partly cloudy', 'weather-few-clouds-symbolic', 'weather-few-clouds-night-symbolic'],
    [3, 'Overcast', 'weather-overcast-symbolic'],
    [48, 'Fog', 'weather-fog-symbolic'],
    [57, 'Drizzle', 'weather-showers-scattered-symbolic'],
    [67, 'Rain', 'weather-showers-symbolic'],
    [77, 'Snow', 'weather-snow-symbolic'],
    [82, 'Rain showers', 'weather-showers-symbolic'],
    [86, 'Snow showers', 'weather-snow-symbolic'],
    [99, 'Thunderstorm', 'weather-storm-symbolic'],
];

const describe = code => CONDITIONS.find(c => code <= c[0]) ?? CONDITIONS[0];

// Current weather from Open-Meteo (free, no account). The city comes from
// preferences, or from the system time zone (Europe/Istanbul → Istanbul).
export class WeatherWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        this._session = new Soup.Session({timeout: 20});
        this._cancellable = new Gio.Cancellable();
        this._place = null;
        this._summary = 'Loading weather…';
        this.report = null; // what the clock's panel shows, once loaded
        ctx.weather = this;

        // The clock takes this into its button; without a clock it stands alone.
        this.actor = new St.BoxLayout({style_class: 'glance-item'});
        this._icon = new St.Icon({
            icon_name: 'weather-few-clouds-symbolic',
            style_class: 'glance-weather-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._temp = new St.Label({style_class: 'glance-big glance-num', text: '–', y_align: Clutter.ActorAlign.CENTER});
        this.actor.add_child(this._icon);
        this.actor.add_child(this._temp);
        addTooltip(this.actor, () => this._summary);

        this.every(15 * 60, () => this._refresh());
    }

    _cityName() {
        const chosen = this.ctx.settings.get_string('weather-city').trim();
        if (chosen)
            return chosen;
        const zone = GLib.TimeZone.new_local().get_identifier() ?? '';
        return zone.includes('/') ? zone.split('/').pop().replace(/_/g, ' ') : '';
    }

    _getJson(url) {
        return new Promise((resolve, reject) => {
            const message = Soup.Message.new('GET', url);
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    if (message.get_status() !== Soup.Status.OK)
                        throw new Error(`HTTP ${message.get_status()}`);
                    resolve(JSON.parse(new TextDecoder().decode(bytes.get_data())));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    async _refresh() {
        try {
            const city = this._cityName();
            if (!city) {
                this._showMessage('No city', 'Set a city in Glance Dock preferences.');
                return;
            }
            if (this._place?.query !== city) {
                const geo = await this._getJson('https://geocoding-api.open-meteo.com/v1/search?count=1&format=json&name=' +
                    encodeURIComponent(city));
                const hit = geo.results?.[0];
                if (!hit) {
                    this._showMessage('Unknown city', `Couldn’t find “${city}”. Set a city in preferences.`);
                    return;
                }
                this._place = {query: city, name: hit.name, lat: hit.latitude, lon: hit.longitude};
            }

            const fahrenheit = this.ctx.settings.get_boolean('weather-fahrenheit');
            const {lat, lon, name} = this._place;
            const data = await this._getJson(
                `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
                '&current=temperature_2m,apparent_temperature,weather_code,is_day&daily=weather_code,sunrise,sunset,temperature_2m_max,temperature_2m_min' +
                `&forecast_days=6&timezone=auto${fahrenheit ? '&temperature_unit=fahrenheit' : ''}`);
            if (!this.actor)
                return;

            const [, label, dayIcon, nightIcon] = describe(data.current.weather_code);
            const temp = Math.round(data.current.temperature_2m);
            // The city's own clock times, without an offset: make them real moments.
            const moment = text => new Date(Date.parse(`${text}Z`) - data.utc_offset_seconds * 1000);
            const days = data.daily.time.map((date, i) => ({
                date,
                sunrise: moment(data.daily.sunrise[i]),
                sunset: moment(data.daily.sunset[i]),
                icon: describe(data.daily.weather_code[i])[2],
                high: Math.round(data.daily.temperature_2m_max[i]),
                low: Math.round(data.daily.temperature_2m_min[i]),
            }));
            const [{high, low}] = days;
            this._icon.icon_name = data.current.is_day ? dayIcon : nightIcon ?? dayIcon;
            setText(this._temp, `${temp}°`);
            this._temp.style_class = 'glance-big glance-num';
            this._summary = `${label} in ${name}\nHigh ${high}°, low ${low}°`;
            this.report = {
                name, label, temp, days, icon: this._icon.icon_name,
                feels: Math.round(data.current.apparent_temperature),
            };
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            console.warn('[Glance Dock] weather:', e);
            this._showMessage('Offline', `Weather unavailable: ${e.message}`);
            this._retrySoon(); // e.g. no network yet right after login
        }
    }

    // One retry a minute after a failure, instead of waiting for the next
    // 15-minute refresh.
    _retrySoon() {
        if (this._retryId || !this.actor)
            return;
        this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this._retryId = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _showMessage(short, long) {
        if (!this.actor)
            return;
        this._icon.icon_name = 'weather-severe-alert-symbolic';
        setText(this._temp, short);
        this._temp.style_class = 'glance-caption'; // a word, not a reading
        this._summary = long;
        this.report = null;
    }

    get summary() {
        return this._summary;
    }

    destroy() {
        this._cancellable.cancel();
        if (this._retryId)
            GLib.source_remove(this._retryId);
        super.destroy();
    }
}
