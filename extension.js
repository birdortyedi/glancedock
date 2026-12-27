import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {AlertHub} from './lib/alerts.js';
import {AiWidget} from './widgets/ai.js';
import {AppsWidget} from './widgets/apps.js';
import {AudioWidget, MicWidget} from './widgets/audio.js';
import {BluetoothWidget} from './widgets/bluetooth.js';
import {ClockWidget} from './widgets/clock.js';
import {DriveWidget} from './widgets/drive.js';
import {FoldersWidget} from './widgets/folders.js';
import {GpuWidget} from './widgets/gpu.js';
import {MediaWidget} from './widgets/media.js';
import {NetworkWidget} from './widgets/network.js';
import {NotesWidget} from './widgets/notes.js';
import {MachinePanel} from './widgets/machine.js';
import {MailWidget} from './widgets/mail.js';
import {NotificationsWidget} from './widgets/notifications.js';
import {PomodoroWidget} from './widgets/pomodoro.js';
import {PowerWidget} from './widgets/power.js';
import {ClipboardWidget} from './widgets/clipboard.js';
import {ScreenshotWidget} from './widgets/screenshot.js';
import {StorageWidget} from './widgets/storage.js';
import {SystemWidget} from './widgets/system.js';
import {TailscaleWidget} from './widgets/tailscale.js';
import {TerminalWidget} from './widgets/terminal.js';
import {TodosWidget} from './widgets/todos.js';
import {TogglesWidget} from './widgets/toggles.js';
import {WeatherWidget} from './widgets/weather.js';

// [settings key, section, class]; each has a show-<key> setting. Widgets
// naming the same section share it; sections run left to right in this order,
// with the bar's spare room shared evenly between them.
const WIDGETS = [
    // Left: your session, to read at a glance
    ['media', 'media', MediaWidget],
    ['audio', 'media', AudioWidget],
    ['pomodoro', 'focus', PomodoroWidget],
    ['ai', 'ai', AiWidget],
    // Centre: what you click most, with your apps in the middle of the screen
    ['notes', 'tools', NotesWidget],
    ['terminal', 'tools', TerminalWidget],
    ['screenshot', 'tools', ScreenshotWidget],
    ['clipboard', 'tools', ClipboardWidget],
    ['folders', 'tools', FoldersWidget],
    ['drive', 'tools', DriveWidget],
    ['mail', 'mail', MailWidget],
    ['apps', 'launch', AppsWidget],
    // Right: the machine, then your day out to the clock, power in the corner
    ['gpu', 'compute', GpuWidget],
    ['system', 'compute', SystemWidget],
    ['storage', 'compute', StorageWidget],
    ['network', 'connections', NetworkWidget],
    ['tailscale', 'connections', TailscaleWidget],
    ['bluetooth', 'connections', BluetoothWidget],
    ['audio', 'controls', MicWidget],
    ['toggles', 'controls', TogglesWidget],
    ['todos', 'controls', TodosWidget],
    ['notifications', 'controls', NotificationsWidget],
    ['weather', 'time', WeatherWidget],
    ['clock', 'time', ClockWidget],
    ['power', 'power', PowerWidget],
];

const FLOAT_GAP = 8; // px around the floating bar
const HIDE_DELAY = 700; // ms after the pointer leaves before the bar slides away
const SPACER = 14; // px, the narrowest gap between sections

// The gap between two sections, with a hairline down its middle. On the
// full-width bar it takes an equal share of the spare room.
function spacer(grows) {
    const gap = new St.Widget({style_class: 'glance-spacer', x_expand: grows, layout_manager: new Clutter.BinLayout()});
    gap.add_child(new St.Widget({style_class: 'glance-spacer-line', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
    return gap;
}

// Height of the Ubuntu Dock (or Dash to Dock) when it sits along the bottom
// of `monitor`, so the island can float just above it. 0 if there's none.
function bottomDockHeight(monitor) {
    const bottom = monitor.y + monitor.height;
    for (const actor of Main.uiGroup.get_children()) {
        if (actor.name !== 'dashtodockContainer' || !actor.visible)
            continue;
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        const centre = x + w / 2;
        const onMonitor = centre >= monitor.x && centre < monitor.x + monitor.width;
        // y + h below the edge also covers an auto-hidden dock that slid away.
        if (onMonitor && w > h && y + h >= bottom - 2 && y > monitor.y + monitor.height / 2)
            return Math.round(h);
    }
    return 0;
}

class Dock {
    constructor(extension, settings) {
        this._extension = extension;
        this._settings = settings;
        this._iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._theme = St.ThemeContext.get_for_stage(global.stage);
        this._widgets = [];
        this._rebuildId = 0;
        this._geometry = '';
        this._alertKey = null;
        this.alerts = new AlertHub(() => this._renderAlert());

        // A strip from the bar down to the screen edge. Without auto-hide it
        // reserves the space, so maximized windows stop above the bar. Only
        // the bar itself takes clicks, so a dock below it (if any) stays usable.
        this.actor = new St.Widget({name: 'glanceDock', layout_manager: new Clutter.BinLayout()});
        // Sections in a row, with a spacer between each pair that takes an equal
        // share of the spare room. _fit() keeps everything within the screen.
        this._island = new St.BoxLayout({
            style_class: 'glance-island',
            reactive: true,
            track_hover: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.START,
        });
        this._island.connect('notify::width', () => this._queueFit());
        this.actor.add_child(this._island);

        this._addChrome();
        // Auto-hide: leaving the bar slides it away; touching the bottom edge brings it back.
        this._hidden = false;
        this._hideId = 0;
        this._island.connect('notify::hover', () => (this._island.hover ? this._show() : this._queueHide()));
        this._edge = new St.Widget({reactive: true, track_hover: true, visible: false});
        this._edge.connect('notify::hover', () => this._edge.hover && this._show());
        // Not fullscreen-tracked: GNOME forces tracked chrome visible, and a
        // visible strip would sit over the bar's bottom row and hide it under
        // the pointer. Shown only while the bar is hidden.
        Main.layoutManager.addChrome(this._edge, {affectsInputRegion: true});
        this._autoHideId = this._settings.connect('changed::auto-hide', () => {
            Main.layoutManager.untrackChrome(this._island);
            Main.layoutManager.removeChrome(this.actor);
            this._addChrome();
            this._show();
        });
        // The alert pill floats just above the bar, so it never squeezes the widgets.
        // GNOME forces fullscreen-tracked chrome visible, so it tracks a holder
        // and the pill inside shows and hides on its own.
        this._alertBin = new St.Bin({child: this._buildAlert()});
        Main.layoutManager.addChrome(this._alertBin, {trackFullscreen: true});

        this._settingsId = this._settings.connect('changed', () => this._queueRebuild());
        this._ifaceId = this._iface.connect('changed::clock-format', () => this._queueRebuild());
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._reposition());
        this._scaleId = this._theme.connect('notify::scale-factor', () => this._reposition());
        // The Ubuntu Dock may start after us or change size; follow it.
        this._followId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._reposition();
            return GLib.SOURCE_CONTINUE;
        });

        this._rebuild();
        this._queueHide(2000); // show the bar briefly at login, then get out of the way
    }

    // The apps show what fits in the space between the two sides. Runs
    // after layout, before the next frame.
    _queueFit() {
        if (this._fitId)
            return;
        this._fitId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._fitId = 0;
            this._fit();
            return false;
        });
    }

    // Shares out the room itself, so the bar's total never exceeds the screen.
    // (Left to itself, GNOME spreads any shortage over every item and trims
    // short readouts like "11%" to "…".) Every other section keeps its full
    // width, with the narrowest spacers; the apps get whatever is left.
    _fit() {
        const apps = this._apps?.actor;
        if (!apps)
            return;
        const node = this._island.get_theme_node();
        const gap = node.get_length('spacing');
        // Not the island's own width: that's what it would like while a new layout is due.
        const bar = this.actor.width - (this._floating ? 2 * FLOAT_GAP * this._theme.scale_factor : 0);
        const width = bar - node.get_horizontal_padding() - 2 * gap;
        const natural = actor => actor.get_preferred_width(-1)[1];
        const shown = [...this._tiles.values()].filter(t => t.visible);
        const others = shown.reduce((sum, t) => sum + natural(t), 0) - natural(apps);
        const spacers = (shown.length - 1) * SPACER * this._theme.scale_factor;
        const room = width - others - spacers;
        this._apps.fit(Math.max(0, room));
    }

    // Auto-hide doesn't reserve space: the bar slides over windows when shown.
    _addChrome() {
        this._autoHide = this._settings.get_boolean('auto-hide');
        Main.layoutManager.addChrome(this.actor, {
            affectsStruts: !this._autoHide, affectsInputRegion: false, trackFullscreen: true,
        });
        Main.layoutManager.trackChrome(this._island, {affectsInputRegion: true, affectsStruts: false});
    }

    _show() {
        if (this._hideId)
            GLib.source_remove(this._hideId);
        this._hideId = 0;
        if (this._hidden) {
            this._hidden = false;
            this._edge.hide();
            this.actor.show();
            this.actor.ease({
                translation_y: 0, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: () => {
                    this._placeAlert();
                    this._updateInputRegion();
                },
            });
        }
        if (!this._island.hover)
            this._queueHide(); // revealed from the edge but never entered
    }

    // In place at once, for a menu opened from the keyboard.
    _showNow() {
        this._show();
        this.actor.remove_all_transitions();
        this.actor.translation_y = 0;
    }

    _queueHide(delay = HIDE_DELAY) {
        if (!this._autoHide || this._hidden || this._hideId)
            return;
        this._hideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            // Stay while hovered, or while a menu or the overview has the screen.
            if (this._island.hover || Main.modalCount > 0)
                return GLib.SOURCE_CONTINUE;
            this._hideId = 0;
            this._hide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hide() {
        this._hidden = true;
        this.actor.ease({
            translation_y: this.actor.height, duration: 220, mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                if (this._hidden) {
                    this.actor.hide();
                    this._edge.show();
                    this._placeAlert();
                }
                this._updateInputRegion();
            },
        });
    }

    // Sliding is a translation, which GNOME doesn't count as moving: it
    // recalculates where the shell takes clicks only when a tracked actor's
    // allocation changes. Without this the bar can show while its clickable
    // area is still below the screen, and every button seems dead.
    _updateInputRegion() {
        Main.layoutManager._queueUpdateRegions(); // private, but stable since GNOME 3
    }

    _buildAlert() {
        const box = new St.BoxLayout({style_class: 'glance-alert-box'});
        box.add_child(new St.Icon({icon_name: 'dialog-warning-symbolic', y_align: Clutter.ActorAlign.CENTER}));
        this._alertLabel = new St.Label({style_class: 'glance-alert-label', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._alertLabel);
        this._alert = new St.Button({
            style_class: 'glance-alert',
            child: box,
            visible: false,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._alert.connect('clicked', () => {
            if (this._alertKey)
                this.alerts.dismiss(this._alertKey);
        });
        return this._alert;
    }

    _renderAlert() {
        if (!this._alert)
            return;
        const top = this.alerts.top();
        this._alertKey = top?.key ?? null;
        this._alert.visible = Boolean(top);
        if (!top)
            return;
        this._alertLabel.text = top.alert.text;
        if (top.alert.level === 'crit')
            this._alert.add_style_class_name('glance-crit');
        else
            this._alert.remove_style_class_name('glance-crit');
        this._placeAlert();
    }

    _placeAlert() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!this._alert?.visible || this._barTop === undefined || !monitor)
            return;
        const [, width] = this._alert.get_preferred_width(-1);
        const [, height] = this._alert.get_preferred_height(width);
        // Above the bar, or above the screen edge while the bar is hidden.
        const base = this._hidden ? monitor.y + monitor.height : this._barTop;
        this._alertBin.set_position(Math.round(monitor.x + (monitor.width - width) / 2),
            Math.round(base - height - 6 * this._theme.scale_factor));
    }

    _queueRebuild() {
        if (this._rebuildId)
            return;
        this._rebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._rebuildId = 0;
            this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuild() {
        this._machine?.destroy();
        this._widgets.forEach(w => w.destroy());
        this._widgets = [];
        this._island.destroy_all_children(); // sections and spacers
        // Floating: rounded, only as wide as its contents, off the screen edge.
        this._floating = this._settings.get_boolean('floating');
        this._island.x_align = this._floating ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL;
        this._island[this._floating ? 'add_style_class_name' : 'remove_style_class_name']('glance-floating');
        this._tiles = new Map(); // section name -> box
        this._spacers = new Map(); // section name -> the spacer before it
        const ctx = {
            extension: this._extension,
            settings: this._settings,
            alerts: this.alerts,
            fitApps: () => this._queueFit(),
            showBar: () => this._showNow(),
            ownApps: new Set(), // app ids with their own button, kept out of "+N"
            barTop: () => this._barTop, // where the bar starts (it can sit above a dock)
            use12h: this._iface.get_string('clock-format') === '12h',
        };
        // The GPU, CPU and memory, and disk meters share one button and panel
        this._machine = ctx.machine = new MachinePanel(ctx);
        for (const [key, section, WidgetClass] of WIDGETS) {
            if (!this._settings.get_boolean(`show-${key}`))
                continue;
            if (key === 'todos' && this._settings.get_boolean('show-clock'))
                continue; // the clock's button and panel have them
            try {
                const widget = new WidgetClass(ctx);
                if (!this._tiles.has(section)) {
                    const gap = spacer(!this._floating);
                    this._island.add_child(gap);
                    this._spacers.set(section, gap);
                    const box = new St.BoxLayout({style_class: 'glance-tile', y_align: Clutter.ActorAlign.CENTER});
                    box.connect('notify::width', () => this._queueFit());
                    this._tiles.set(section, box);
                    this._island.add_child(box);
                }
                widget.actor.y_align = Clutter.ActorAlign.CENTER; // every widget on the bar's centre line
                const actor = section === 'compute' ? ctx.machine.actor : widget.actor;
                if (!actor.get_parent())
                    this._tiles.get(section).add_child(actor);
                actor.connect('notify::visible', () => this._syncSections());
                this._widgets.push(widget);
            } catch (e) {
                console.error(`[Glance Dock] could not start the ${key} widget:`, e);
            }
        }
        this._apps = this._widgets.find(w => w instanceof AppsWidget) ?? null;
        this._apps?.actor.connect('notify::width', () => this._queueFit());
        this._syncSections();
        this._geometry = '';
        this._reposition();
        this._queueFit();
    }

    // A section with nothing to show goes, and the spacer before it; the first
    // one showing has no spacer.
    _syncSections() {
        let first = true;
        for (const [section, box] of this._tiles) {
            box.visible = box.get_children().some(actor => actor.visible);
            this._spacers.get(section).visible = box.visible && !first;
            first &&= !box.visible;
        }
        this._queueFit();
    }

    _reposition() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const scale = this._theme.scale_factor;
        const islandHeight = Math.round(this._settings.get_int('dock-height') * scale);
        const offset = this._settings.get_int('bottom-offset');
        const below = offset >= 0 ? Math.round(offset * scale) : bottomDockHeight(monitor);
        const total = islandHeight + (this._floating ? FLOAT_GAP * scale : 0) + below;

        const geometry = `${monitor.x},${monitor.y + monitor.height - total},${monitor.width},${total}`;
        if (geometry === this._geometry)
            return;
        this._geometry = geometry;
        this._barTop = monitor.y + monitor.height - total;
        this.actor.set_position(monitor.x, this._barTop);
        this.actor.set_size(monitor.width, total);
        if (this._hidden)
            this.actor.translation_y = total;
        this._edge.set_position(monitor.x, monitor.y + monitor.height - 1);
        this._edge.set_size(monitor.width, 1);
        this._island.height = islandHeight;
        this._placeAlert();
    }

    destroy() {
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        GLib.source_remove(this._followId);
        if (this._hideId)
            GLib.source_remove(this._hideId);
        if (this._fitId)
            global.compositor.get_laters().remove(this._fitId);
        this._settings.disconnect(this._autoHideId);
        this._settings.disconnect(this._settingsId);
        this._iface.disconnect(this._ifaceId);
        Main.layoutManager.disconnect(this._monitorsId);
        this._theme.disconnect(this._scaleId);
        this._machine?.destroy();
        this._widgets.forEach(w => w.destroy());
        this._widgets = [];
        Main.layoutManager.removeChrome(this._alertBin);
        this._alertBin.destroy();
        this._alert = null;
        Main.layoutManager.removeChrome(this._edge);
        this._edge.destroy();
        Main.layoutManager.untrackChrome(this._island);
        Main.layoutManager.removeChrome(this.actor);
        this.actor.remove_all_transitions();
        this.actor.destroy();
    }
}

// Hides GNOME's top bar, except in Activities (Super), where the calendar,
// Wi-Fi menu and tray icons stay reachable. A hidden bar reserves no space.
class TopBar {
    constructor(settings) {
        this._settings = settings;
        this._box = Main.layoutManager.panelBox;
        this._inOverview = Main.overview.visible;
        this._hidden = false;
        this._settingsId = settings.connect('changed::hide-top-bar', () => this._sync());
        this._overviewIds = [
            Main.overview.connect('showing', () => this._setOverview(true)),
            Main.overview.connect('hidden', () => this._setOverview(false)),
        ];
        this._sync();
    }

    _setOverview(shown) {
        this._inOverview = shown;
        this._sync();
    }

    // GNOME adds the top bar as chrome that reserves space and follows
    // fullscreen; re-adding it changes both.
    _track(hidden) {
        if (hidden === this._hidden)
            return;
        this._hidden = hidden;
        Main.layoutManager.removeChrome(this._box);
        Main.layoutManager.addChrome(this._box, {affectsStruts: !hidden, trackFullscreen: !hidden});
    }

    _sync() {
        const hide = this._settings.get_boolean('hide-top-bar');
        this._track(hide);
        this._box.visible = !hide || this._inOverview;
    }

    destroy() {
        this._settings.disconnect(this._settingsId);
        this._overviewIds.forEach(id => Main.overview.disconnect(id));
        this._track(false);
        this._box.show();
    }
}

export default class GlanceDockExtension extends Extension {
    enable() {
        const settings = this.getSettings();
        this._dock = new Dock(this, settings);
        this._topBar = new TopBar(settings);
    }

    disable() {
        this._topBar?.destroy();
        this._topBar = null;
        this._dock?.destroy();
        this._dock = null;
    }
}
