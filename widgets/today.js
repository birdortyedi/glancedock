import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Calendar from 'resource:///org/gnome/shell/ui/calendar.js';

import {CENTER, card, label, line} from '../lib/panel.js';
import {addPopup} from '../lib/popup.js';
import {formatClock, formatDuration, vbox} from '../lib/utils.js';

const SHOWN_EVENTS = 4; // rows; with more events, the last row says how many

const dayStart = (date, offset = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
const toDateTime = date => GLib.DateTime.new_from_unix_local(Math.floor(date.getTime() / 1000));

// The sun's path from sunrise to sunset, with the part behind it lit.
class SunArc {
    constructor(use12h) {
        this._use12h = use12h;
        this.actor = vbox({style_class: 'glance-sun', x_expand: true});
        this._area = new St.DrawingArea({style_class: 'glance-sun-arc', x_expand: true});
        this._area.connect('repaint', () => this._draw());
        const times = new St.BoxLayout();
        this._rise = label('', 'glance-caption glance-num');
        this._text = label('', 'glance-caption', {x_expand: true, x_align: CENTER});
        this._set = label('', 'glance-caption glance-num');
        [this._rise, this._text, this._set].forEach(l => times.add_child(l));
        this.actor.add_child(this._area);
        this.actor.add_child(times);
    }

    // Needs today and tomorrow from the forecast. Hidden without them, and
    // where the sun doesn't rise or set today.
    show(days, now = new Date()) {
        const [today, tomorrow] = days ?? [];
        this.actor.visible = Boolean(tomorrow) && today.sunset > today.sunrise;
        if (!this.actor.visible)
            return;
        const {sunrise, sunset} = today;
        const clock = date => formatClock(toDateTime(date), this._use12h);
        this._rise.text = clock(sunrise);
        this._set.text = clock(sunset);
        this._up = now >= sunrise && now < sunset;
        this._fraction = Math.max(0, Math.min(1, (now - sunrise) / (sunset - sunrise)));
        this._text.text = this._up
            ? `${formatDuration(sunset - now)} of daylight left`
            : `sunrise in ${formatDuration((now < sunrise ? sunrise : tomorrow.sunrise) - now)}`;
        this._area.queue_repaint();
    }

    _draw() {
        const cr = this._area.get_context();
        const [width, height] = this._area.get_surface_size();
        const px = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const sun = 7 * px;
        const [x, base] = [width / 2, height - sun]; // the middle of the horizon
        const [rx, ry] = [width / 2 - 2 * sun, base - sun - px];
        const path = (from, to) => {
            cr.save();
            cr.translate(x, base);
            cr.scale(rx, ry);
            cr.newPath();
            cr.arc(0, 0, 1, Math.PI * (1 + from), Math.PI * (1 + to));
            cr.restore();
            cr.stroke();
        };
        cr.setSourceRGBA(0.5, 0.5, 0.5, 0.5);
        cr.setLineWidth(px);
        cr.moveTo(0, base);
        cr.lineTo(width, base);
        cr.stroke();
        cr.setLineWidth(2 * px);
        path(this._up ? this._fraction : 0, 1);
        if (this._up) {
            cr.setSourceRGBA(0.96, 0.76, 0.48, 1); // #f5c37a
            path(0, this._fraction);
            const angle = Math.PI * (1 + this._fraction);
            cr.arc(x + rx * Math.cos(angle), base + ry * Math.sin(angle), sun, 0, 2 * Math.PI);
            cr.fill();
        }
        cr.$dispose();
    }
}

// Opens above the clock: the date with the next event, the weather and the sun;
// under them the month, the chosen day's events with the forecast, and the todos. The month and the events are GNOME's own, from the calendars
// in Settings → Online Accounts. Built on first use, so it costs nothing before.
export class TodayPanel {
    // `tasks` is the clock's TaskList, if todos are on.
    constructor(button, ctx, tasks) {
        this._ctx = ctx;
        this._tasks = tasks;
        this._menu = addPopup(button, () => this._refresh());
        // GNOME loads one range of events for everyone: go back to this month.
        this._menu.connect('open-state-changed', (_m, open) => open && this._tasks?.focusEntry());
        this._menu.connect('menu-closed', () => this._calendar?.setDate(new Date()));
    }

    get isOpen() {
        return this._menu.isOpen;
    }

    _build() {
        const panel = vbox({style_class: 'glance-panel glance-today'});
        this._menu.box.add_child(panel);

        const top = new St.BoxLayout({style_class: 'glance-panel-card glance-panel-strip'});
        const text = vbox({y_align: CENTER, style_class: 'glance-today-headline'});
        this._date = label('', 'glance-today-date');
        this._next = label('', 'glance-muted');
        this._next.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(this._date);
        text.add_child(this._next);
        top.add_child(text);
        this._now = new St.BoxLayout({style_class: 'glance-today-now', y_align: CENTER});
        top.add_child(this._now);
        this._sun = new SunArc(this._ctx.use12h);
        top.add_child(this._sun.actor);
        panel.add_child(top);

        const row = new St.BoxLayout({style_class: 'glance-panel-columns'});
        panel.add_child(row);

        const month = card('glance-today-month');
        this._source = new Calendar.DBusEventSource();
        this._calendar = new Calendar.Calendar();
        this._calendar.setEventSource(this._source);
        this._calendar.set({x_expand: true, x_align: CENTER});
        month.add_child(this._calendar);
        row.add_child(month);

        const plan = card('glance-today-plan');
        this._events = vbox({style_class: 'glance-panel-list'});
        plan.add_child(this._events);
        if (this._ctx.weather) {
            plan.add_child(new St.Widget({y_expand: true})); // the forecast sits at the bottom
            plan.add_child(line());
            this._forecast = vbox({style_class: 'glance-panel-list'});
            plan.add_child(this._forecast);
        }
        row.add_child(plan);
        this._day = new Date();
        this._calendar.connect('selected-date-changed', (_c, date) => {
            this._day = new Date(date.to_unix() * 1000);
            this._showEvents();
        });
        this._source.connect('changed', () => this._showEvents());
        this._source.connect('notify::has-calendars', () => this._showEvents());

        if (this._tasks) {
            const todos = card('glance-today-todos');
            todos.add_child(label('Todos', 'glance-panel-title'));
            todos.add_child(this._tasks.section.actor);
            row.add_child(todos);
        }
    }

    _refresh() {
        if (!this._calendar)
            this._build();
        this._date.text = GLib.DateTime.new_now_local().format('%A, %-d %B');
        this._calendar.setDate(new Date());
        this._showEvents();
        this._sun.show(this._ctx.weather?.report?.days);
        if (this._forecast)
            this._showWeather(this._ctx.weather);
    }

    _showEvents() {
        this._showNext();
        const [start, end, now] = [dayStart(this._day), dayStart(this._day, 1), new Date()];
        const isToday = start <= now && now < end;
        this._events.destroy_all_children();
        this._events.add_child(label(isToday ? 'Today' : toDateTime(start).format('%A, %-d %B'), 'glance-panel-title'));

        // What's over goes last, so it never hides what's still to come.
        const over = event => isToday && event.end < now;
        const events = this._source.getEvents(start, end).sort((a, b) => over(a) - over(b));
        const shown = events.length > SHOWN_EVENTS ? SHOWN_EVENTS - 1 : events.length;
        for (const event of events.slice(0, shown)) {
            const row = new St.BoxLayout({style_class: 'glance-panel-row'});
            const time = this._eventTime(event, start, end);
            row.add_child(label(time, `glance-caption glance-today-time ${/\d/.test(time) ? 'glance-num' : ''}`));
            const summary = label(event.summary, '', {x_expand: true});
            summary.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(summary);
            row.opacity = over(event) ? 120 : 255;
            this._events.add_child(row);
        }
        if (events.length > shown)
            this._events.add_child(label(`+${events.length - shown} more`, 'glance-muted'));
        if (!events.length) {
            this._events.add_child(label(this._source.hasCalendars
                ? 'Nothing planned' : 'Add a calendar in Settings → Online Accounts', 'glance-muted'));
        }
    }

    // Only while this month is showing: other months' events replace today's.
    _showNext() {
        const now = new Date();
        if (this._day.getMonth() !== now.getMonth() || this._day.getFullYear() !== now.getFullYear())
            return;
        const next = this._source.getEvents(now, dayStart(now, 1)).find(event => event.date > now);
        this._next.visible = this._source.hasCalendars;
        this._next.text = next
            ? `${formatClock(toDateTime(next.date), this._ctx.use12h)} (in ${formatDuration(next.date - now)}) ${next.summary}`
            : 'Nothing else today';
    }

    _eventTime(event, start, end) {
        const clock = date => formatClock(toDateTime(date), this._ctx.use12h);
        if (event.date >= start && (event.date > start || event.end < end))
            return clock(event.date);
        return event.end < end ? `–${clock(event.end)}` : 'all day'; // began earlier, or covers the day
    }

    _showWeather({report, summary}) {
        this._now.destroy_all_children();
        this._forecast.destroy_all_children();
        if (!report) {
            const text = label(summary, 'glance-muted');
            text.clutter_text.line_wrap = true;
            this._forecast.add_child(text);
            return;
        }
        this._now.add_child(new St.Icon({icon_name: report.icon, style_class: 'glance-today-icon', y_align: CENTER}));
        this._now.add_child(label(`${report.temp}°`, 'glance-num glance-today-temp'));
        const text = vbox({y_align: CENTER});
        text.add_child(label(report.label, ''));
        text.add_child(label(`Feels like ${report.feels}°`, 'glance-muted'));
        this._now.add_child(text);

        for (const day of report.days.slice(1)) {
            const row = new St.BoxLayout({style_class: 'glance-panel-row'});
            const date = GLib.DateTime.new_local(...day.date.split('-').map(Number), 12, 0, 0);
            row.add_child(label(date.format('%A'), '', {x_expand: true}));
            row.add_child(new St.Icon({icon_name: day.icon, style_class: 'popup-menu-icon', y_align: CENTER}));
            row.add_child(label(`${day.high}°`, 'glance-num glance-today-degrees'));
            row.add_child(label(`${day.low}°`, 'glance-num glance-today-degrees glance-muted'));
            this._forecast.add_child(row);
        }
    }

    // The menu itself goes with its button.
    destroy() {
        this._calendar = null;
        this._source?.destroy();
    }
}
