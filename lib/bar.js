import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {setText, vbox} from './utils.js';

// A thin bar filled to a fraction and coloured by level.
export class Meter {
    constructor() {
        // BinLayout centres a child unless it expands. The track sets its own
        // expand flags so the fill's don't pass up and stretch the bar.
        this.actor = new St.Widget({style_class: 'glance-bar-track', layout_manager: new Clutter.BinLayout(), x_expand: false, y_expand: false});
        this._fill = new St.Widget({style_class: 'glance-bar-fill', x_align: Clutter.ActorAlign.START, x_expand: true, y_expand: true});
        this.actor.add_child(this._fill);
        this.actor.connect('notify::width', () => this._resize());
        this._fraction = 0;
    }

    set(fraction, level = 'ok') {
        this._fraction = Math.max(0, Math.min(1, fraction || 0));
        this._resize();
        for (const name of ['warn', 'crit'])
            this.actor[name === level ? 'add_style_class_name' : 'remove_style_class_name'](`glance-${name}`);
    }

    // Only while on screen: a rebuild also changes sizes as the old meter goes away.
    _resize() {
        if (this.actor.get_stage())
            this._fill.width = Math.round(this._fraction * this.actor.width);
    }
}

// A small meter: caption and value on one line, a thin bar underneath.
// set(fraction, text, level) fills the bar and colours it by level.
export class BarStat {
    constructor(caption) {
        this.actor = vbox({style_class: 'glance-barstat', y_align: Clutter.ActorAlign.CENTER});
        const top = new St.BoxLayout({style_class: 'glance-barstat-top'});
        this.caption = new St.Label({text: caption, style_class: 'glance-caption', y_align: Clutter.ActorAlign.END});
        this.value = new St.Label({style_class: 'glance-value glance-num', x_expand: true, x_align: Clutter.ActorAlign.END});
        top.add_child(this.caption);
        top.add_child(this.value);
        this._meter = new Meter();
        this.actor.add_child(top);
        this.actor.add_child(this._meter.actor);
    }

    set(fraction, text, level = 'ok') {
        setText(this.value, text);
        this._meter.set(fraction, level);
    }
}
