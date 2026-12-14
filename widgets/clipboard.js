import Meta from 'gi://Meta';
import St from 'gi://St';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {addPopup, clearMenu, iconButton} from '../lib/popup.js';
import {addTooltip} from '../lib/tooltip.js';
import {Widget} from '../lib/widget.js';

const KEEP = 10;
const LONGEST = 100000; // characters; bigger copies aren't kept
const SHOWN = 60; // characters of each entry in the list

// The last things you copied, at module level so a screen lock doesn't
// empty it. Kept in memory only: never written to disk, gone when you log
// out. Copies a password manager marks as secret are never kept.
const history = [];

// Clipboard history: click for the last 10 texts you copied; click one to
// copy it again.
export class ClipboardWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        this.actor = iconButton('edit-paste-symbolic');
        this._menu = addPopup(this.actor, () => this._fill());
        addTooltip(this.actor, () => (this._menu.isOpen ? null
            : `Clipboard: ${history.length ? `the last ${history.length} you copied` : 'nothing copied yet'}\n` +
              'Click to copy one again (kept in memory only)'));
        this._selection = global.display.get_selection();
        this._ownerId = this._selection.connect('owner-changed', (_s, type, source) => {
            if (type !== Meta.SelectionType.SELECTION_CLIPBOARD || !source)
                return;
            const types = source.get_mimetypes();
            if (types.includes('x-kde-passwordManagerHint')) // KeePassXC and others mark secrets so
                return;
            if (!types.some(t => t.startsWith('text/') || t === 'UTF8_STRING' || t === 'STRING'))
                return;
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_c, text) => this._add(text));
        });
    }

    _add(text) {
        if (!text?.trim() || text.length > LONGEST)
            return;
        const i = history.indexOf(text);
        if (i >= 0)
            history.splice(i, 1);
        history.unshift(text);
        history.length = Math.min(history.length, KEEP);
    }

    _fill() {
        clearMenu(this._menu);
        if (!history.length)
            this._menu.addMenuItem(new PopupMenu.PopupMenuItem('Nothing copied yet', {reactive: false}));
        for (const text of history) {
            const line = text.replace(/\s+/g, ' ').trim();
            const label = line.length > SHOWN ? `${line.slice(0, SHOWN - 1)}…` : line;
            this._menu.addAction(label, () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text));
        }
        if (history.length) {
            this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._menu.addAction('Clear history', () => (history.length = 0), 'edit-clear-all-symbolic');
        }
    }

    destroy() {
        this._selection.disconnect(this._ownerId);
        super.destroy();
    }
}
