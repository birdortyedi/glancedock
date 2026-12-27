import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {addTooltip} from '../lib/tooltip.js';
import {formatClock, setText, vbox} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';
import {TodayPanel} from './today.js';

export class ClockWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        // One button for the day: the weather, then the time over a short date.
        // Click for the calendar, forecast and todos.
        const box = new St.BoxLayout({style_class: 'glance-clock-box'});
        const weather = ctx.weather?.actor;
        if (weather) {
            weather.get_parent().remove_child(weather);
            weather.reactive = false; // its hover text joins the button's
            weather.y_align = Clutter.ActorAlign.CENTER;
            box.add_child(weather);
        }
        const text = vbox({y_align: Clutter.ActorAlign.CENTER});
        this._time = new St.Label({style_class: 'glance-big glance-num', x_align: Clutter.ActorAlign.END});
        this._date = new St.Label({style_class: 'glance-caption', x_align: Clutter.ActorAlign.END});
        text.add_child(this._time);
        text.add_child(this._date);
        box.add_child(text);
        this.actor = new St.Button({style_class: 'glance-button glance-tall', child: box, can_focus: true});
        this._panel = new TodayPanel(this.actor, ctx);
        addTooltip(this.actor, () => (this._panel.isOpen ? null
            : [GLib.DateTime.new_now_local().format('%A, %-d %B %Y'), ctx.weather?.summary,
                'Click for your calendar, forecast and todos'].filter(Boolean).join('\n')));
        this.every(1, () => this._update());
    }

    _update() {
        const now = GLib.DateTime.new_now_local();
        setText(this._time, formatClock(now, this.ctx.use12h));
        setText(this._date, now.format('%a %-d %b'));
    }

    destroy() {
        this._panel.destroy();
        super.destroy();
    }
}
