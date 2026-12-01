import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {addPopup, clearMenu, iconButton} from '../lib/popup.js';
import {addTooltip} from '../lib/tooltip.js';
import {readText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

const FILES = 'org.gnome.Nautilus.desktop';
const BOOKMARKS = GLib.build_filenamev([GLib.get_user_config_dir(), 'gtk-3.0', 'bookmarks']);

// Files, with your folders a right-click away. Click opens or focuses Files
// (lit while it's open, and kept out of the main apps' "+N"); right-click
// lists Home plus the bookmarks in Files' sidebar (so editing them in Files
// edits this list), each opening in Files.
export class FoldersWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        this._files = Shell.AppSystem.get_default().lookup_app(FILES);
        this.actor = iconButton('folder-symbolic');
        this.actor.button_mask = St.ButtonMask.ONE | St.ButtonMask.THREE;
        this._menu = addPopup(this.actor, () => this._fill(), 3);
        this.actor.connect('clicked', (_b, mouse) => mouse === 1 && this._files?.activate());
        addTooltip(this.actor, () => (this._menu.isOpen ? null : 'Files\nClick to open, right-click for your folders'));
        if (this._files) {
            ctx.ownApps.add(FILES);
            this._stateId = this._files.connect('notify::state', () => this._sync());
            this._sync();
        }
    }

    _sync() {
        const open = this._files.state !== Shell.AppState.STOPPED;
        this.actor[open ? 'add_style_class_name' : 'remove_style_class_name']('glance-active');
    }

    destroy() {
        if (this._stateId)
            this._files.disconnect(this._stateId);
        super.destroy();
    }

    _fill() {
        clearMenu(this._menu);
        const home = GLib.filename_to_uri(GLib.get_home_dir(), null);
        this._add(home, 'Home', 'user-home-symbolic');
        this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        for (const line of (readText(BOOKMARKS) ?? '').split('\n')) {
            const [uri, ...rest] = line.trim().split(' ');
            if (!uri || uri === home)
                continue;
            const name = rest.join(' ') || decodeURIComponent(uri.replace(/\/$/, '').split('/').pop());
            const remote = !uri.startsWith('file://');
            this._add(uri, name, remote ? 'folder-remote-symbolic' : 'folder-symbolic');
        }
    }

    _add(uri, name, icon) {
        this._menu.addAction(name, () => {
            // Files (Nautilus) explicitly; it also connects remote places like Drive.
            try {
                Gio.DesktopAppInfo.new(FILES)
                    .launch_uris([uri], global.create_app_launch_context(0, -1));
            } catch (e) {
                Main.notify('Couldn’t open the folder', e.message);
            }
        }, icon);
    }
}
