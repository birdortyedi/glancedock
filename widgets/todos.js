import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {addPopup, clearMenu} from '../lib/popup.js';
import {addTooltip} from '../lib/tooltip.js';
import {readText, setText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

const TASK = /^(\s*[-*] \[)([ xX])(\] )(.*)$/;
const PATH = GLib.build_filenamev([GLib.get_user_config_dir(), 'glancedock', 'todos.md']);
const SHOWN_DONE = 5;

// The file as it is now. Changes start from this, not from what was last
// shown, so an edit just saved in another editor isn't overwritten.
const fresh = () => (readText(PATH) ?? '').split('\n');

// The tasks in ~/.config/glancedock/todos.md (Markdown checkboxes), with a box
// to add more. `section` goes in a menu: the clock's panel, or the todo button's. onCount(done, all) runs on every change.
export class TaskList {
    constructor(onCount = null) {
        this._onCount = onCount;
        this.section = new PopupMenu.PopupMenuSection();
        this._list = new PopupMenu.PopupMenuSection();
        // A long list scrolls instead of growing off the screen.
        const holder = new PopupMenu.PopupMenuSection();
        const scroll = new St.ScrollView({
            style_class: 'glance-todo-list', child: this._list.actor, hscrollbar_policy: St.PolicyType.NEVER,
        });
        holder.actor.add_child(scroll);
        this.section.addMenuItem(this._entryItem());
        this.section.addMenuItem(holder);
        this._clearItem = this.section.addAction('Clear completed', () => this._write(
            fresh().filter(line => !TASK.test(line) || line.match(TASK)[2] === ' ')), 'edit-clear-all-symbolic');

        this._monitor = Gio.File.new_for_path(PATH).monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._monitor.connect('changed', () => this._load());
        this._load();
    }

    focusEntry() {
        this._entry.grab_key_focus();
    }

    _entryItem() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._entry = new St.Entry({style_class: 'glance-entry', hint_text: 'Add a task…', x_expand: true, can_focus: true});
        this._entry.clutter_text.connect('activate', () => {
            const text = this._entry.text.trim();
            if (!text)
                return;
            this._entry.text = '';
            const lines = fresh();
            this._write([...lines.filter((line, i) => line || i < lines.length - 1), `- [ ] ${text}`, '']);
        });
        this._entry.clutter_text.connect('key-press-event', (_t, event) => {
            const first = this._list.box.get_first_child();
            if (event.get_key_symbol() !== Clutter.KEY_Down || !first)
                return Clutter.EVENT_PROPAGATE;
            first.grab_key_focus();
            return Clutter.EVENT_STOP;
        });
        item.add_child(this._entry);
        return item;
    }

    _load() {
        this._lines = (readText(PATH) ?? '').split('\n');
        const tasks = this._lines.map((line, i) => {
            const m = line.match(TASK);
            return m ? {i, line, done: m[2] !== ' ', text: m[4].trim()} : null;
        }).filter(Boolean);
        const open = tasks.filter(t => !t.done);
        const done = tasks.filter(t => t.done);
        this._onCount?.(done.length, tasks.length);

        clearMenu(this._list);
        for (const task of [...open, ...done.slice(-SHOWN_DONE)])
            this._list.addMenuItem(this._taskItem(task));
        this._clearItem.visible = done.length > 0;
    }

    // A click, Enter or Space ticks or unticks a task; the menu stays open.
    _taskItem(task) {
        const item = new PopupMenu.PopupBaseMenuItem({activate: false});
        item.add_child(new St.Icon({
            icon_name: task.done ? 'checkbox-checked-symbolic' : 'checkbox-symbolic',
            style_class: 'popup-menu-icon',
        }));
        const label = new St.Label({text: task.text, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        label.clutter_text.line_wrap = true;
        if (task.done)
            label.add_style_class_name('glance-todo-done');
        item.add_child(label);
        const tick = () => {
            const lines = fresh();
            if (lines[task.i] !== task.line) { // the file changed meanwhile: show it, don't overwrite it
                this._load();
                return Clutter.EVENT_STOP;
            }
            lines[task.i] = lines[task.i].replace(TASK, `$1${task.done ? ' ' : 'x'}$3$4`);
            this._write(lines);
            return Clutter.EVENT_STOP;
        };
        item.connect('button-release-event', tick);
        item.connect('key-press-event', (_i, event) => {
            if (![Clutter.KEY_Return, Clutter.KEY_KP_Enter, Clutter.KEY_space].includes(event.get_key_symbol()))
                return Clutter.EVENT_PROPAGATE;
            this.focusEntry(); // before the focused row goes away
            return tick();
        });
        return item;
    }

    _write(lines) {
        GLib.mkdir_with_parents(GLib.path_get_dirname(PATH), 0o755);
        GLib.file_set_contents(PATH, lines.join('\n'));
        this._load();
    }

    destroy() {
        this._monitor.cancel();
        this.section.destroy();
    }
}

// Only without the clock, whose button and panel have the tasks otherwise: a
// tick box like the bell, with how many tasks are open. Click to see them.
export class TodosWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        const count = new St.Label({style_class: 'glance-num glance-badge', y_align: Clutter.ActorAlign.CENTER});
        const box = new St.BoxLayout({style_class: 'glance-iconic'});
        box.add_child(new St.Icon({icon_name: 'checkbox-checked-symbolic'}));
        box.add_child(count);
        this.actor = new St.Button({style_class: 'glance-icon-button', child: box, can_focus: true});
        this._open = 0;
        addTooltip(this.actor, () => (this._menu.isOpen ? null
            : `${this._open || 'No'} open task${this._open === 1 ? '' : 's'}\nClick to see, tick and add tasks`));
        this._menu = addPopup(this.actor);
        this._tasks = new TaskList((done, all) => {
            this._open = all - done;
            setText(count, String(this._open));
            count.visible = this._open > 0;
            this.actor[this._open ? 'add_style_class_name' : 'remove_style_class_name']('glance-active');
        });
        this._menu.addMenuItem(this._tasks.section);
        this._menu.connect('open-state-changed', (_m, open) => open && this._tasks.focusEntry());
    }

    destroy() {
        this._tasks.destroy();
        super.destroy();
    }
}
