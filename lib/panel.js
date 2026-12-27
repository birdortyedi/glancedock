import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {addTooltip} from './tooltip.js';
import {vbox} from './utils.js';

// The pieces both big panels (the day and the machine) are made of.

export const CENTER = Clutter.ActorAlign.CENTER;

export const label = (text, style_class, params = {}) => new St.Label({text, style_class, y_align: CENTER, ...params});

export function card(style) {
    return vbox({style_class: `glance-panel-card ${style}`});
}

export function line() {
    return new St.Widget({style_class: 'glance-panel-line'});
}

// A line of labels and buttons; the first one takes the room that's left and
// is cut short when there isn't enough.
export function row(first, ...rest) {
    const box = new St.BoxLayout({style_class: 'glance-panel-row'});
    first.x_expand = true;
    if (first instanceof St.Label)
        first.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    [first, ...rest].filter(Boolean).forEach(child => box.add_child(child));
    return box;
}

// A small button inside a panel, with an icon or a word.
export function smallButton(what, tooltip, onClick) {
    const icon = what.endsWith('-symbolic');
    const button = new St.Button({
        style_class: icon ? 'glance-mini' : 'glance-pill',
        child: icon ? new St.Icon({icon_name: what}) : new St.Label({text: what}),
        accessible_name: tooltip,
        can_focus: true, y_align: CENTER,
    });
    button.connect('clicked', () => onClick(button));
    addTooltip(button, () => tooltip);
    return button;
}

const ASK_FOR = 4; // seconds

// A small button for something that can't be undone: the first click turns it
// into a red question, a second one within a few seconds does it. `makeRoom`
// lists what to hide in the meantime, so the question fits on the same line.
export function askingButton(what, tooltip, question, onConfirm, makeRoom = []) {
    let timer = 0;
    const calm = () => {
        if (timer)
            GLib.source_remove(timer);
        timer = 0;
    };
    const button = smallButton(what, tooltip, () => {
        if (timer) {
            reset();
            onConfirm();
            return;
        }
        look = [button.child, button.style_class];
        button.set_child(new St.Label({text: question}));
        button.style_class = 'glance-pill glance-ask';
        makeRoom.forEach(actor => actor.hide());
        timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, ASK_FOR, () => {
            timer = 0;
            reset();
            return GLib.SOURCE_REMOVE;
        });
    });
    let look = null;
    const reset = () => {
        calm();
        button.set_child(look[0]);
        button.style_class = look[1];
        makeRoom.forEach(actor => actor.show());
    };
    button.connect('destroy', calm);
    return button;
}
