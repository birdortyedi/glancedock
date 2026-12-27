import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {LONGEST, fit, labelOf, matches, parsePins, pngSize, same, withClip} from '../lib/clips.js';
import {addPopup, clearMenu, iconButton} from '../lib/popup.js';
import {addTooltip} from '../lib/tooltip.js';
import {readText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

const SHORTCUT = 'clipboard-shortcut';
const PINS = GLib.build_filenamev([GLib.get_user_data_dir(), 'glancedock', 'pins.json']);
const PICTURE = [112, 64]; // px, the most a picture takes in the list
const CLIPBOARD = St.ClipboardType.CLIPBOARD;

// The last things you copied, at module level so a screen lock doesn't
// empty it. Kept in memory only, gone when you log out; only what you pin is
// saved (in PINS, readable by you alone).
let history = [];
let pins = null; // read when first needed
// Copies a password manager marks as secret are never kept. GNOME may offer
// the text again, unmarked, once the password manager lets go of it, so its
// checksum is remembered to recognise it.
let secret = null;

const checksum = text => GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);

function loadPins() {
    if (pins)
        return;
    const saved = readText(PINS);
    pins = saved === null ? [] : parsePins(saved);
    if (!pins) { // damaged: set it aside instead of overwriting it with the next pin
        console.warn(`[Glance Dock] Clipboard: couldn’t read ${PINS}, moved it to pins.json.bak`);
        GLib.rename(PINS, `${PINS}.bak`);
        pins = [];
    }
}

function savePins() {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(PINS), 0o700);
        GLib.file_set_contents_full(PINS, new TextEncoder().encode(JSON.stringify(pins.map(p => p.text))),
            GLib.FileSetContentsFlags.CONSISTENT, 0o600);
    } catch (e) {
        Main.notify('Couldn’t save the pinned texts', e.message);
    }
}

// GNOME draws a picture icon as a square; squeeze it back to its own shape.
function picture(clip) {
    const [width, height] = fit(clip.width, clip.height, ...PICTURE);
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const icon = new St.Icon({
        gicon: Gio.BytesIcon.new(clip.bytes), icon_size: PICTURE[0],
        scale_x: width / PICTURE[0], scale_y: height / PICTURE[0],
    });
    const frame = new St.Widget({
        width: width * scale, height: height * scale, clip_to_allocation: true, y_align: Clutter.ActorAlign.CENTER,
    });
    frame.add_child(icon);
    return frame;
}

// Clipboard history: the last 10 texts and pictures you copied, with the ones
// you pinned on top. Open it with a click or the shortcut, type to search,
// Enter or a click copies one again. On a row, Ctrl+P pins and Delete removes.
export class ClipboardWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        loadPins();
        this.actor = iconButton('edit-paste-symbolic');
        this._menu = addPopup(this.actor, () => this._fill());
        this._buildMenu();
        addTooltip(this.actor, () => (this._menu.isOpen ? null
            : `Clipboard: ${history.length ? `the last ${history.length} you copied` : 'nothing copied yet'}` +
              `${pins.length ? `, ${pins.length} pinned` : ''}\nClick to copy one again`));

        this._selection = global.display.get_selection();
        this._ownerId = this._selection.connect('owner-changed', (_s, type, source) => {
            if (type === Meta.SelectionType.SELECTION_CLIPBOARD && source)
                this._copied(source.get_mimetypes());
        });
        const bound = Main.wm.addKeybinding(SHORTCUT, ctx.settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this._open());
        if (bound === Meta.KeyBindingAction.NONE && ctx.settings.get_strv(SHORTCUT).length)
            console.warn('[Glance Dock] Clipboard: the shortcut is taken by something else');
    }

    _copied(types) {
        const clipboard = St.Clipboard.get_default();
        if (types.includes('x-kde-passwordManagerHint')) { // KeePassXC and others mark secrets so
            clipboard.get_text(CLIPBOARD, (_c, text) => (secret = text ? checksum(text) : secret));
        } else if (types.some(t => t.startsWith('text/plain') || ['UTF8_STRING', 'STRING', 'TEXT'].includes(t))) {
            clipboard.get_text(CLIPBOARD, (_c, text) => this._addText(text));
        } else if (types.includes('image/png')) {
            clipboard.get_content(CLIPBOARD, 'image/png', (_c, bytes) => this._addPicture(bytes));
        }
    }

    _addText(text) {
        if (!text?.trim() || text.length > LONGEST || (secret && checksum(text) === secret))
            return;
        if (!pins.some(p => p.text === text)) // a pinned text is already in the list
            history = withClip(history, {text});
    }

    _addPicture(bytes) {
        // Copied right here: GNOME frees `bytes` once this returns, and using
        // it later crashes the whole shell.
        const data = bytes?.toArray();
        const size = data && pngSize(data);
        if (size)
            history = withClip(history, {bytes: new GLib.Bytes(data), width: size[0], height: size[1]});
    }

    _open() {
        if (this._menu.isOpen) {
            this._menu.close(BoxPointer.PopupAnimation.FULL);
            return;
        }
        this.ctx.showBar();
        this._fill();
        this._menu.open(BoxPointer.PopupAnimation.FULL);
    }

    _buildMenu() {
        const top = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._entry = new St.Entry({style_class: 'glance-entry', hint_text: 'Search what you copied…', x_expand: true, can_focus: true});
        this._entry.clutter_text.connect('text-changed', () => this._filter());
        this._entry.clutter_text.connect('activate', () => this._firstShown()?.activate(Clutter.get_current_event()));
        this._entry.clutter_text.connect('key-press-event', (_t, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Down)
                return Clutter.EVENT_PROPAGATE;
            this._firstShown()?.grab_key_focus();
            return Clutter.EVENT_STOP;
        });
        top.add_child(this._entry);
        this._menu.addMenuItem(top);

        this._list = new PopupMenu.PopupMenuSection();
        this._scroll = new St.ScrollView({
            style_class: 'glance-clip-list',
            hscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            child: this._list.actor,
        });
        const holder = new PopupMenu.PopupMenuSection();
        holder.actor.add_child(this._scroll);
        this._menu.addMenuItem(holder);
        this._empty = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._menu.addMenuItem(this._empty);

        this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._clear = this._menu.addAction('Clear history (pinned stay)', () => (history = []), 'edit-clear-all-symbolic');
        this._menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                return;
            this._entry.text = '';
            this._scroll.vadjustment.value = 0;
            this._entry.grab_key_focus();
        });
    }

    _fill() {
        clearMenu(this._list);
        this._rows = [...pins.map(clip => this._row(clip, true)), ...history.map(clip => this._row(clip, false))];
        this._rows.forEach(row => this._list.addMenuItem(row));
        this._clear.visible = history.length > 0;
        this._filter();
    }

    _filter() {
        const rows = this._rows ?? [];
        rows.forEach(row => (row.visible = matches(row._clip, this._entry.text)));
        const any = rows.some(row => row.visible);
        this._scroll.visible = any;
        this._empty.visible = !any;
        this._empty.label.text = rows.length ? 'Nothing matches' : 'Nothing copied yet';
    }

    _firstShown() {
        return this._rows.find(row => row.visible);
    }

    _row(clip, pinned) {
        const row = new PopupMenu.PopupBaseMenuItem();
        row._clip = clip;
        if (clip.bytes)
            row.add_child(picture(clip));
        const label = new St.Label({text: labelOf(clip), x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(label);
        row.label_actor = label;

        const button = (icon, name, act) => {
            const b = new St.Button({
                style_class: 'glance-mini',
                child: new St.Icon({icon_name: icon}),
                accessible_name: name,
                y_align: Clutter.ActorAlign.CENTER,
                track_hover: true,
                opacity: 140,
            });
            b.connect('notify::hover', () => (b.opacity = b.hover || b.has_style_class_name('glance-active') ? 255 : 140));
            b.connect('clicked', act);
            row.add_child(b);
            return b;
        };
        const pin = () => this._pin(clip, pinned);
        const remove = () => this._remove(clip, pinned);
        if (clip.text !== undefined) { // pictures stay in memory, so they can't be pinned
            const b = button('view-pin-symbolic', pinned ? 'Unpin' : 'Pin', pin);
            if (pinned) {
                b.add_style_class_name('glance-active');
                b.opacity = 255;
            }
        }
        button('edit-delete-symbolic', 'Remove', remove);

        row.connect('key-focus-in', () => ensureActorVisibleInScrollView(this._scroll, row));
        row.connect('key-press-event', (_r, event) => {
            const key = event.get_key_symbol();
            if (key === Clutter.KEY_Delete)
                remove();
            else if (key === Clutter.KEY_p && event.has_control_modifier() && clip.text !== undefined)
                pin();
            else
                return Clutter.EVENT_PROPAGATE;
            return Clutter.EVENT_STOP;
        });
        row.connect('activate', () => {
            const clipboard = St.Clipboard.get_default();
            if (clip.bytes)
                clipboard.set_content(CLIPBOARD, 'image/png', clip.bytes);
            else
                clipboard.set_text(CLIPBOARD, clip.text);
            this._menu.close(BoxPointer.PopupAnimation.FULL); // the list is inside a scroll view, so it can't by itself
        });
        return row;
    }

    _pin(clip, pinned) {
        if (pinned) {
            pins = pins.filter(p => !same(p, clip));
            history = withClip(history, clip);
        } else {
            pins = [...pins, clip];
            history = history.filter(c => !same(c, clip));
        }
        savePins();
        this._refill();
    }

    _remove(clip, pinned) {
        if (pinned) {
            pins = pins.filter(p => !same(p, clip));
            savePins();
        } else {
            history = history.filter(c => !same(c, clip));
        }
        this._refill();
    }

    // Rebuilds the open list, keeping the search.
    _refill() {
        this._entry.grab_key_focus(); // before the focused row goes away
        this._fill();
    }

    destroy() {
        Main.wm.removeKeybinding(SHORTCUT);
        this._selection.disconnect(this._ownerId);
        super.destroy();
    }
}
