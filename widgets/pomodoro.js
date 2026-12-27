import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {BarStat} from '../lib/bar.js';
import {addTooltip} from '../lib/tooltip.js';
import {readText, setText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

// The timer's state, at module level so a running block survives a screen
// lock (GNOME turns the extension off and on) and the bar rebuilding.
// `silenced`: whether the timer turned notifications off (so it only turns
// back on what it turned off).
const state = {phase: 'focus', running: false, remaining: null, endAt: 0, full: null, silenced: false};

// Also kept on disk: reloading GNOME Shell or logging out ends everything at
// once, and notifications would stay off with nothing left to turn them on.
const PATH = GLib.build_filenamev([GLib.get_user_cache_dir(), 'glancedock', 'pomodoro.json']);
let saved = readText(PATH);

function restore() {
    try {
        Object.assign(state, JSON.parse(saved));
    } catch {
        return; // nothing saved yet
    }
    if (state.running && state.endAt <= Date.now()) // it ended meanwhile
        Object.assign(state, {phase: 'focus', running: false, remaining: null});
}
restore();

function save() {
    const now = JSON.stringify(state);
    if (now === saved)
        return;
    saved = now;
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(PATH), 0o700);
        GLib.file_set_contents(PATH, now);
    } catch (e) {
        console.warn(`[Glance Dock] pomodoro: ${e.message}`);
    }
}

// Click to start or pause, right-click to reset. A finished focus block
// starts the break; a finished break waits for you. While a focus block
// runs, notifications are silenced (Do Not Disturb), if pomodoro-silence is on.
export class PomodoroWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        // An idle timer takes the current length (it may have changed in Preferences).
        const full = this._length();
        if (state.remaining === null || (!state.running && state.remaining === state.full))
            state.remaining = full;
        state.full = full;

        // A readout: phase, countdown, and a bar that fills as the block runs.
        this._stat = new BarStat('focus');
        this._stat.actor.add_style_class_name('glance-focus');
        this.actor = new St.Button({
            style_class: 'glance-item glance-button',
            child: this._stat.actor,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
            can_focus: true,
        });
        this.actor.connect('clicked', (_b, button) => (button === 3 ? this._reset() : this._toggle()));
        addTooltip(this.actor, () => {
            const left = this._left();
            const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
            const what = state.phase === 'focus' ? 'focus' : 'break';
            const quiet = state.silenced ? '\nNotifications are silenced until the break' : '';
            return `${time} of ${what} left${quiet}\nClick to ${state.running ? 'pause' : 'start'}, right-click to reset`;
        });
        this._notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this.every(1, () => this._tick());
    }

    // Do Not Disturb while a focus block runs; your own setting is left alone.
    _syncSilence(keep = true) {
        const want = keep && state.running && state.phase === 'focus' && this.ctx.settings.get_boolean('pomodoro-silence');
        if (want && !state.silenced && this._notifications.get_boolean('show-banners')) {
            this._notifications.set_boolean('show-banners', false);
            state.silenced = true;
        } else if (!want && state.silenced) {
            this._notifications.set_boolean('show-banners', true);
            state.silenced = false;
        }
        save();
    }

    _length(phase = state.phase) {
        const key = phase === 'focus' ? 'pomodoro-work-minutes' : 'pomodoro-break-minutes';
        return this.ctx.settings.get_int(key) * 60;
    }

    _left() {
        return state.running
            ? Math.max(0, Math.ceil((state.endAt - Date.now()) / 1000))
            : state.remaining;
    }

    _start(seconds) {
        state.endAt = Date.now() + seconds * 1000;
        state.running = true;
    }

    _toggle() {
        if (state.running) {
            state.remaining = this._left();
            state.running = false;
        } else {
            this._start(state.remaining);
        }
        this._render();
    }

    _reset() {
        state.running = false;
        state.phase = 'focus';
        state.remaining = state.full = this._length();
        this._render();
    }

    _tick() {
        if (state.running && this._left() === 0) {
            if (state.phase === 'focus') {
                state.phase = 'break';
                this._start(this._length());
                this._syncSilence(); // before the banner, so it shows
                Main.notify('Focus block done', `Take ${this._length() / 60} minutes.`);
            } else {
                state.phase = 'focus';
                state.running = false;
                state.remaining = state.full = this._length();
                Main.notify('Break is over', 'Click the timer when you’re ready.');
            }
        }
        this._render();
    }

    _render() {
        const left = this._left();
        const total = this._length();
        const idle = !state.running && left === total;
        let caption = state.phase;
        if (!state.running && !idle)
            caption = 'paused';
        setText(this._stat.caption, caption);
        const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
        this._stat.set(1 - left / total, clock, state.phase === 'break' ? 'warn' : 'ok');
        this._stat.actor[state.running ? 'add_style_class_name' : 'remove_style_class_name']('glance-running');
        this._syncSilence();
    }

    // A screen lock turns the extension off too: keep the quiet through it,
    // but never leave notifications off once the bar is really gone.
    destroy() {
        if (!Main.sessionMode.isLocked)
            this._syncSilence(false);
        super.destroy();
    }
}
