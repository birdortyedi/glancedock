import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';

import {card, CENTER, label} from '../lib/panel.js';
import {addPopup} from '../lib/popup.js';
import {vbox} from '../lib/utils.js';

const COLUMNS = 3;
const OFTEN = 6; // apps in the "Often used" part
const RESULTS = 30; // more than fits, and enough to find anything
const ICON_SIZE = 24;
const ARROWS = {
    [Clutter.KEY_Up]: [-1, 0], [Clutter.KEY_Down]: [1, 0],
    [Clutter.KEY_Left]: [0, -1], [Clutter.KEY_Right]: [0, 1],
};

// Every app, in a small panel above `button`: a search field that always has
// the keyboard, the apps you use often, then all of them by name. Arrows move
// the selection, Enter opens it.
export class LauncherPanel {
    // `onBar(app)` says whether the bar already has a button for the app.
    constructor(button, onBar) {
        this._onBar = onBar;
        this._system = Shell.AppSystem.get_default();
        this._changedId = this._system.connect('installed-changed', () => (this._all = null));
        this._menu = addPopup(button, () => this._fill());
        this._menu.connect('open-state-changed', (_m, open) => open && this._entry.grab_key_focus());
    }

    get isOpen() {
        return this._menu.isOpen;
    }

    _build() {
        const panel = vbox({style_class: 'glance-panel'});
        this._menu.box.add_child(panel);
        this._entry = new St.Entry({hint_text: 'Search apps…', can_focus: true, x_expand: true});
        this._entry.clutter_text.connect('text-changed', () => this._show());
        this._entry.clutter_text.connect('activate', () => this._selected && this._open(this._selected._app));
        this._entry.clutter_text.connect('key-press-event', (_t, event) => {
            const arrow = ARROWS[event.get_key_symbol()];
            if (!arrow)
                return Clutter.EVENT_PROPAGATE;
            this._move(...arrow);
            return Clutter.EVENT_STOP;
        });
        panel.add_child(this._entry);

        const box = card('glance-launcher');
        this._list = vbox({style_class: 'glance-launcher-sections', x_expand: true});
        this._scroll = new St.ScrollView({
            style_class: 'glance-launcher-list', child: this._list,
            hscrollbar_policy: St.PolicyType.NEVER, overlay_scrollbars: true,
        });
        box.add_child(this._scroll);
        panel.add_child(box);
    }

    _fill() {
        if (!this._entry)
            this._build();
        this._all ??= this._system.get_installed().filter(info => info.should_show())
            .map(info => this._system.lookup_app(info.get_id())).filter(Boolean)
            .sort((a, b) => a.get_name().localeCompare(b.get_name()));
        if (this._entry.text)
            this._entry.text = ''; // shows everything
        else
            this._show();
    }

    // Everything, or what matches the search with the best match selected.
    _show() {
        this._list.destroy_all_children();
        this._rows = []; // rows of buttons, as the arrows go through them
        this._selected = null;
        const query = this._entry.text.trim();
        if (query) {
            const found = Shell.AppSystem.search(query).flat()
                .map(id => this._system.lookup_app(id)).filter(app => app?.get_app_info()?.should_show());
            this._section(found.length ? 'Results' : 'No apps match', found.slice(0, RESULTS));
            this._select(this._rows[0]?.[0]);
        } else {
            const often = Shell.AppUsage.get_default().get_most_used()
                .filter(app => app.get_app_info()?.should_show() && !this._onBar(app)).slice(0, OFTEN);
            if (often.length)
                this._section('Often used', often);
            this._section('All apps', this._all);
        }
        this._scroll.vadjustment.value = 0;
    }

    _section(title, apps) {
        const section = vbox();
        this._list.add_child(section);
        section.add_child(label(title, 'glance-panel-title glance-launcher-title'));
        for (let i = 0; i < apps.length; i += COLUMNS) {
            const buttons = apps.slice(i, i + COLUMNS).map(app => this._button(app));
            const line = new St.BoxLayout({style_class: 'glance-launcher-row'});
            buttons.forEach(button => line.add_child(button));
            section.add_child(line);
            this._rows.push(buttons);
        }
    }

    _button(app) {
        const box = new St.BoxLayout({style_class: 'glance-item', x_expand: true});
        box.add_child(app.create_icon_texture(ICON_SIZE));
        const name = label(app.get_name(), '', {x_expand: true});
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(name);
        const button = new St.Button({
            style_class: 'glance-launcher-app', child: box, track_hover: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO,
        });
        button._app = app;
        button.connect('clicked', (_b, mouse) => this._open(app, mouse === 2));
        return button;
    }

    _move(down, right) {
        const row = this._rows.findIndex(buttons => buttons.includes(this._selected));
        if (row < 0) {
            this._select(this._rows[0]?.[0]);
            return;
        }
        const column = this._rows[row].indexOf(this._selected);
        const next = this._rows[row + down] ?? this._rows[row];
        this._select(next[Math.max(0, Math.min(column + right, next.length - 1))]);
    }

    _select(button) {
        this._selected?.remove_style_class_name('glance-selected');
        this._selected = button ?? null;
        if (!button)
            return;
        button.add_style_class_name('glance-selected');
        if (button.has_allocation())
            ensureActorVisibleInScrollView(this._scroll, button);
    }

    // Opens the app, or goes to it if it's running; middle-click opens a new window.
    _open(app, newWindow = false) {
        this._menu.close(BoxPointer.PopupAnimation.FULL);
        if (newWindow && app.can_open_new_window())
            app.open_new_window(-1);
        else
            app.activate();
    }

    // The menu itself goes with its button.
    destroy() {
        this._system.disconnect(this._changedId);
    }
}
