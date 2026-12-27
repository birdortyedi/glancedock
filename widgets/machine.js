import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Meter} from '../lib/bar.js';
import {addPopup} from '../lib/popup.js';
import {addTooltip} from '../lib/tooltip.js';
import {askingButton, card, CENTER, label, line, row, smallButton} from '../lib/panel.js';
import {cpuTemperature, formatSize, GB, groupOf, mainCommand, parseFolders, programName, sampleGroups, stopCommand} from '../lib/usage.js';
import {formatDuration, levelFor, readText, setText, vbox} from '../lib/utils.js';
import {isFree} from './gpu.js';
import {drives} from './storage.js';

const EVERY = 2; // seconds between readings while the panel is open
const SHOWN_APPS = 7;
const SHOWN_PROGRAMS = 3; // per GPU, the largest
const SHOWN_FOLDERS = 4;
const KEPT = 150; // readings in the charts: five minutes, one every 2 s
const HOME = GLib.get_home_dir();
const TRASH = `${GLib.get_user_data_dir()}/Trash/files`;
// The system's own: Anaconda's, often first on the PATH, can't reach the trash.
const GIO = GLib.file_test('/usr/bin/gio', GLib.FileTest.IS_EXECUTABLE) ? '/usr/bin/gio' : 'gio';
const FOLDERS = `${GLib.get_user_cache_dir()}/glancedock/folders.json`;
const POWER = 'net.hadess.PowerProfiles';
const POWER_MODES = [['power-saver', 'Saver'], ['balanced', 'Balanced'], ['performance', 'Performance']];

const history = {cpu: [], ram: []}; // fractions, oldest first; kept while the bar rebuilds
let measuring = false; // whether `du` is going through the home folder

// Runs a command and hands its output to `done`, or null if it failed.
function run(argv, done, cancellable = null) {
    try {
        Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE)
            .communicate_utf8_async(null, cancellable, (proc, res) => {
                let out = null;
                try {
                    out = proc.communicate_utf8_finish(res)[1];
                } catch {
                    return; // cancelled: the panel is gone
                }
                done(out, proc.get_if_exited() && proc.get_exit_status() === 0);
            });
    } catch (e) {
        console.warn(`[Glance Dock] couldn’t run ${argv[0]}: ${e.message}`);
        done(null, false);
    }
}

// The last five minutes of one reading, as a line over a faint fill.
class Chart {
    constructor(name, key) {
        this._key = key;
        this.actor = vbox({style_class: 'glance-chart'});
        this._note = label('', 'glance-caption');
        this._value = label('', 'glance-num');
        this.actor.add_child(row(label(name, 'glance-panel-title'), this._note, this._value));
        this._area = new St.DrawingArea({style_class: 'glance-chart-area', x_expand: true});
        this._area.connect('repaint', () => this._draw());
        this.actor.add_child(this._area);
    }

    show(value, note) {
        setText(this._value, value);
        setText(this._note, note);
        this._area.queue_repaint();
    }

    _draw() {
        const cr = this._area.get_context();
        const [width, height] = this._area.get_surface_size();
        const px = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const readings = history[this._key];
        const x = i => width - (readings.length - 1 - i) * width / (KEPT - 1);
        const y = f => height - px - f * (height - 2 * px);
        cr.setSourceRGBA(1, 1, 1, 0.08);
        cr.rectangle(0, height - px, width, px);
        cr.fill();
        if (readings.length > 1) {
            readings.forEach((f, i) => (i ? cr.lineTo(x(i), y(f)) : cr.moveTo(x(i), y(f))));
            cr.setLineWidth(1.5 * px);
            cr.setLineJoin(1); // round
            cr.setSourceRGBA(0.91, 0.90, 0.94, 0.7);
            cr.strokePreserve();
            cr.lineTo(width, height);
            cr.lineTo(x(0), height);
            cr.closePath();
            cr.setSourceRGBA(0.91, 0.90, 0.94, 0.08);
            cr.fill();
        }
        cr.$dispose();
    }
}

// One button around the GPU, CPU and memory, and disk meters, and the panel it
// opens: the last minutes and the power mode; under them the GPUs with their
// programs, the busiest apps, and what fills the disk. Built on first use.
// Lists hold still while the pointer is on them, so a row can't move away
// from under a click.
export class MachinePanel {
    constructor(ctx) {
        this._ctx = ctx;
        this._cancellable = new Gio.Cancellable();
        this._recording = false;
        this._stopping = new Set(); // programs asked to stop
        this.gpus = null; // the GPU widget, once there is one
        this._describe = [];
        this.box = new St.BoxLayout({style_class: 'glance-meters'});
        this.actor = new St.Button({style_class: 'glance-button', child: this.box, can_focus: true, y_align: CENTER});
        this._menu = addPopup(this.actor, () => this._prepare());
        this._menu.connect('open-state-changed', (_m, open) => this._watch(open));
        addTooltip(this.actor, () => (this.isOpen ? null
            : [...this._describe.map(f => f()), 'Click for programs, apps and folders'].filter(Boolean).join('\n')));
    }

    get isOpen() {
        return this._menu.isOpen;
    }

    // Adds a meter to the button; `describe` gives its lines of the hover text.
    add(actor, describe) {
        this.box.add_child(actor);
        this._describe.push(describe);
    }

    // From the CPU and memory meters; without them there are no charts.
    record(key, fraction) {
        this._recording = true;
        history[key].push(fraction);
        if (history[key].length > KEPT)
            history[key].shift();
    }

    gpusChanged() {
        if (!this.isOpen)
            return;
        // Show it at once when a program you stopped is gone.
        const running = new Set(this.gpus.machines.flatMap(m => m.gpus.flatMap(g => g.programs.map(p => p.pid))));
        const ended = [...this._stopping].filter(pid => !running.has(pid));
        ended.forEach(pid => this._stopping.delete(pid));
        this._showGpus(ended.length > 0);
    }

    _build() {
        const panel = vbox({style_class: 'glance-panel'});
        this._menu.box.add_child(panel);
        const strip = new St.BoxLayout({style_class: 'glance-panel-card glance-panel-strip'});
        this._cpu = new Chart('Processor', 'cpu');
        this._ram = new Chart('Memory', 'ram');
        this._cpu.actor.add_style_class_name('glance-panel-first');
        strip.add_child(this._cpu.actor);
        strip.add_child(this._ram.actor);
        strip.add_child(this._buildPower());
        panel.add_child(strip);

        const columns = new St.BoxLayout({style_class: 'glance-panel-columns'});
        panel.add_child(columns);
        const column = style => {
            const box = card(style);
            box.set({reactive: true, track_hover: true, x_expand: true});
            columns.add_child(box);
            return box;
        };
        if (this.gpus)
            this._gpuCard = column('glance-panel-first');
        const apps = this._appCard = column('glance-panel-other');
        apps.add_child(row(label('Apps', 'glance-panel-title'),
            label('cpu', 'glance-caption glance-app-cpu'), label('memory', 'glance-caption glance-app-memory'),
            new St.Widget({style_class: 'glance-mini-space'})));
        this._appList = vbox({style_class: 'glance-panel-list'});
        apps.add_child(this._appList);
        apps.add_child(new St.Widget({y_expand: true}));
        apps.add_child(line());
        apps.add_child(this._link('System Monitor', () => this._launch('gnome-system-monitor -p')));

        const disk = this._diskCard = column('glance-panel-other');
        this._diskList = vbox({style_class: 'glance-panel-blocks'});
        disk.add_child(this._diskList);
        disk.add_child(new St.Widget({y_expand: true}));
        disk.add_child(line());
        const tools = row(this._link('Disk Usage Analyzer', () => this._launch('baobab')),
            this._link('Disks', () => this._launch('gnome-disks')));
        disk.add_child(tools);
    }

    // One button per power mode, the current one lit. Hidden on computers
    // without power modes.
    _buildPower() {
        const box = vbox({style_class: 'glance-chart', visible: false});
        box.add_child(row(label('Power mode', 'glance-panel-title')));
        const modes = new St.BoxLayout({style_class: 'glance-modes', y_expand: true, y_align: CENTER});
        box.add_child(modes);
        const [path, iface] = ['/net/hadess/PowerProfiles', 'org.freedesktop.DBus.Properties'];
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null, POWER, path, POWER, this._cancellable, (_s, res) => {
            let proxy;
            try {
                proxy = Gio.DBusProxy.new_for_bus_finish(res);
            } catch {
                return; // no such service, or the panel is gone
            }
            const has = (proxy.get_cached_property('Profiles')?.recursiveUnpack() ?? []).map(p => p.Profile);
            const buttons = POWER_MODES.filter(([id]) => has.includes(id)).map(([id, name]) => {
                const button = new St.Button({style_class: 'glance-mode', label: name, x_expand: true, can_focus: true});
                button.connect('clicked', () => Gio.DBus.system.call(POWER, path, iface, 'Set',
                    new GLib.Variant('(ssv)', [POWER, 'ActiveProfile', new GLib.Variant('s', id)]),
                    null, Gio.DBusCallFlags.NONE, -1, this._cancellable, (bus, result) => {
                        try {
                            bus.call_finish(result);
                        } catch (e) {
                            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                                Main.notify('Couldn’t change the power mode', e.message);
                        }
                    }));
                modes.add_child(button);
                return [id, button];
            });
            const sync = () => {
                const now = proxy.get_cached_property('ActiveProfile')?.unpack();
                buttons.forEach(([id, button]) => (button.checked = id === now));
            };
            this._power = proxy;
            this._powerId = proxy.connect('g-properties-changed', sync);
            box.visible = buttons.length > 0;
            sync();
        });
        return box;
    }

    _prepare() {
        if (!this._appCard)
            this._build();
        this._groups = null; // the first reading has nothing to compare with
        this._showStrip();
        if (this._gpuCard)
            this._showGpus(true);
        this._showApps(true);
        this._showDisk(true);
    }

    // Readings run only while the panel is open.
    _watch(open) {
        if (this._timer)
            GLib.source_remove(this._timer);
        if (this._soon)
            GLib.source_remove(this._soon);
        this._timer = this._soon = 0;
        if (!open)
            return;
        this.gpus?.refresh();
        // CPU use needs two readings: take the second one early.
        this._soon = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
            this._soon = 0;
            this._showApps();
            return GLib.SOURCE_REMOVE;
        });
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, EVERY, () => {
            this._showStrip();
            this._showApps();
            return GLib.SOURCE_CONTINUE;
        });
        this._checkTrash();
    }

    _showStrip() {
        this._cpu.actor.visible = this._ram.actor.visible = this._recording;
        const last = key => history[key].at(-1) ?? 0;
        const temperature = cpuTemperature();
        this._cpu.show(`${Math.round(last('cpu') * 100)}%`, temperature ? `${temperature}°` : '');
        const total = Number(readText('/proc/meminfo')?.match(/MemTotal:\s+(\d+)/)?.[1]) * 1024;
        this._ram.show(`${Math.round(last('ram') * 100)}%`, `${(last('ram') * total / GB).toFixed(1)} of ${Math.round(total / GB)} GB`);
    }

    // While the pointer or the keyboard is in a card, it stays as it is.
    _busy(box) {
        const focus = global.stage.key_focus;
        return box.hover || Boolean(focus && box.contains(focus));
    }

    _showGpus(force = false) {
        if (!this._gpuCard || (!force && this._busy(this._gpuCard)))
            return;
        this._gpuCard.destroy_all_children();
        this.gpus.machines.forEach((m, i) => {
            if (i)
                this._gpuCard.add_child(line());
            this._gpuCard.add_child(this._machine(m));
        });
    }

    _machine(m) {
        const box = vbox({style_class: 'glance-panel-blocks'});
        const free = m.gpus.filter(isFree).length;
        const buttons = [];
        if (!m.offline && m.gpus.length > free) {
            const on = this.gpus.isWatched(m);
            const bell = smallButton('preferences-system-notifications-symbolic',
                on ? 'You’ll be told when a GPU frees up here. Click to cancel' : 'Tell me when a GPU frees up here', () => {
                    this.gpus.toggleWatch(m);
                    this._showGpus(true);
                });
            if (on)
                bell.add_style_class_name('glance-active');
            buttons.push(bell);
        }
        if (!m.local && this._ctx.terminal) {
            buttons.push(smallButton('utilities-terminal-symbolic', `Open a terminal on ${m.name}`, () => {
                this._menu.close(BoxPointer.PopupAnimation.FULL);
                this._ctx.terminal.ssh(m.name);
            }));
        }
        if (!m.local) {
            buttons.push(smallButton('edit-copy-symbolic', `Copy “ssh ${m.name}”`, () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, `ssh ${m.name}`);
                this._menu.close(BoxPointer.PopupAnimation.FULL);
                Main.notify('Copied', `ssh ${m.name}`);
            }));
        }
        const state = m.offline ? 'offline' : m.gpus.length ? `${free} of ${m.gpus.length} free` : 'checking…';
        const head = row(label(m.local ? 'This computer' : m.name, 'glance-panel-title'), label(state, 'glance-caption'), ...buttons);
        box.add_child(head);
        for (const g of m.offline ? [] : m.gpus) {
            const share = `${(g.used / 1024).toFixed(1)} of ${Math.round(g.total / 1024)} GB`;
            const block = vbox();
            block.add_child(row(isFree(g) ? label('Free', 'glance-accent') : label(`${g.util}%`, 'glance-num'),
                label(share, 'glance-caption'),
                label(`${g.temp}°`, `glance-num glance-gpu-temp${g.temp >= 85 ? ' glance-crit' : ''}`)));
            const meter = new Meter();
            meter.set(g.util / 100, g.temp >= 85 ? 'crit' : 'ok');
            block.add_child(meter.actor);
            const programs = g.programs.toSorted((a, b) => b.memory - a.memory);
            for (const program of programs.slice(0, SHOWN_PROGRAMS))
                block.add_child(this._program(m, program));
            if (programs.length > SHOWN_PROGRAMS)
                block.add_child(row(label(`+${programs.length - SHOWN_PROGRAMS} more`, 'glance-muted')));
            box.add_child(block);
        }
        return box;
    }

    _program(m, program) {
        const {name, seconds, user} = program;
        const mine = user && user === (m.user ?? GLib.get_user_name());
        const age = seconds < 60 ? 'just started' : formatDuration(seconds * 1000);
        const time = label(mine || !user ? age : `${user}, ${age}`, 'glance-caption');
        const stop = mine && askingButton('window-close-symbolic', `Stop ${name}`, 'Stop it?', () => {
            const script = `${stopCommand(program)} && sleep 2`; // time to end before the next look
            const argv = m.local ? ['sh', '-c', script]
                : ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', m.name, `sh -c ${GLib.shell_quote(script)}`];
            time.text = 'stopping…';
            this._stopping.add(program.pid);
            run(argv, (_out, ok) => {
                if (!ok)
                    Main.notify(`Couldn’t stop ${name}`, 'It may have ended already.');
                this.gpus?.refresh();
            }, this._cancellable);
        }, [time]);
        return row(label(name, ''), time, stop || null);
    }

    // Every app with what it uses now, the heaviest first.
    _apps() {
        const now = {time: GLib.get_monotonic_time(), groups: sampleGroups()};
        const before = this._groups;
        this._groups = now;
        // Web apps (Outlook, Teams) live inside the browser's group: name it after the browser.
        const owners = new Map();
        for (const app of Shell.AppSystem.get_default().get_running()) {
            const webApp = /-[a-p]{32}-/.test(app.get_id());
            for (const pid of app.get_pids()) {
                const group = groupOf(pid);
                if (group && (!owners.has(group) || !webApp))
                    owners.set(group, app);
            }
        }
        const total = (history.ram.length && Number(readText('/proc/meminfo')?.match(/MemTotal:\s+(\d+)/)?.[1]) * 1024) || 32 * GB;
        const found = new Map(); // name -> row
        for (const [group, {cpu, memory}] of now.groups) {
            const past = before?.groups.get(group);
            const share = past ? Math.max(0, cpu - past.cpu) / (now.time - before.time) / GLib.get_num_processors() : 0;
            if (memory < 100 * 1024 ** 2 && share < 0.01)
                continue;
            const app = owners.get(group);
            const shell = group.includes('/org.gnome.Shell@');
            const name = shell ? 'GNOME Shell' : app?.get_name() ?? this._nameOf(group);
            const entry = found.get(name) ?? {name, app: null, cpu: 0, memory: 0};
            entry.app ??= shell ? null : app ?? null;
            entry.cpu += share;
            entry.memory += memory;
            found.set(name, entry);
        }
        const weight = a => a.cpu + a.memory / total;
        return [...found.values()].sort((a, b) => weight(b) - weight(a)).slice(0, SHOWN_APPS);
    }

    // For a group no open window belongs to: the app it was started as, or
    // else its largest program.
    _nameOf(group) {
        const program = programName(mainCommand(group));
        const app = Shell.AppSystem.get_default().lookup_app(`${program}.desktop`);
        return app?.get_name() ?? program;
    }

    _showApps(force = false) {
        const measured = Boolean(this._groups);
        const apps = this._apps(); // also when held still, to keep the readings going
        if (!force && this._busy(this._appCard))
            return;
        this._appList.destroy_all_children();
        for (const {name, app, cpu, memory} of apps) {
            const use = label(measured ? `${Math.round(cpu * 100)}%` : '–', 'glance-num glance-app-cpu');
            const size = label(formatSize(memory), 'glance-num glance-app-memory');
            const title = label(name, '');
            const quit = app ? askingButton('window-close-symbolic', `Quit ${name}`, 'Quit it?', () => {
                app.request_quit(); // asks politely: an app with unsaved work can still say no
                setText(use, '');
                setText(size, 'quitting…');
            }, [use, size]) : new St.Widget({style_class: 'glance-mini-space'});
            this._appList.add_child(row(title, use, size, quit));
        }
    }

    _showDisk(force = false) {
        if (!force && this._busy(this._diskCard))
            return;
        const list = this._diskList;
        list.destroy_all_children();
        const drive = (name, {free, used}) => {
            const block = vbox();
            block.add_child(row(label(name, 'glance-panel-title'), label(`${formatSize(free)} free`, 'glance-caption')));
            const meter = new Meter();
            meter.set(used, levelFor(used));
            block.add_child(meter.actor);
            list.add_child(block);
        };
        drives().forEach(d => drive(d.path === '/' ? 'Disk' : d.path.split('/').pop(), d));
        for (const m of this.gpus?.machines ?? []) {
            if (!m.local && m.disk && !m.offline)
                drive(`Disk on ${m.name}`, m.disk);
        }
        list.add_child(line());

        let saved = null;
        try {
            saved = JSON.parse(readText(FOLDERS));
        } catch {
            // never measured, or unreadable: offer to measure
        }
        const note = measuring ? 'measuring…'
            : saved ? GLib.DateTime.new_from_unix_local(saved.when).format('%-d %b, %H:%M') : '';
        const again = measuring ? null : smallButton(saved ? 'view-refresh-symbolic' : 'Measure',
            saved ? 'Measure again (takes up to a minute)' : 'Find the largest folders (takes up to a minute)', () => this._measure());
        const largest = vbox();
        largest.add_child(row(label('Largest folders', 'glance-panel-title'), label(note, 'glance-caption'), again));
        list.add_child(largest);
        for (const {path, name, size} of saved?.folders ?? []) {
            const button = this._link(name, () => {
                this._menu.close(BoxPointer.PopupAnimation.FULL);
                Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(path, null), global.create_app_launch_context(0, -1));
            });
            largest.add_child(row(button, label(formatSize(size), 'glance-num')));
        }
        if (this._trash) {
            list.add_child(line());
            const size = label(formatSize(this._trash), 'glance-num');
            list.add_child(row(label('Trash', ''), size,
                askingButton('Empty', 'Delete what’s in the trash for good', 'Delete for good?', () => {
                    run([GIO, 'trash', '--empty'], (_out, ok) => {
                        if (!ok)
                            Main.notify('Couldn’t empty the trash', 'Try it from Files.');
                        this._checkTrash();
                    }, this._cancellable);
                }, [size])));
        }
    }

    _checkTrash() {
        // Without the folder's own size, which stays at its largest ever (megabytes) when emptied.
        run(['sh', '-c', 'cd "$0" && du -sk . && stat -c %b .', TRASH], out => {
            const [total, , own] = (out ?? '').split(/\s+/).map(Number);
            const trash = Math.max(0, total * 1024 - own * 512) || 0;
            if (trash !== this._trash) {
                this._trash = trash;
                if (this.isOpen)
                    this._showDisk(true);
            }
        }, this._cancellable);
    }

    // Goes through the home folder at the lowest priority. It finishes, and is
    // remembered, even if the panel closes in the meantime.
    _measure() {
        if (measuring)
            return;
        measuring = true;
        this._showDisk(true);
        run(['nice', '-n', '19', 'ionice', '-c', '3', 'du', '-xk', '--max-depth=1', HOME], out => {
            measuring = false;
            const folders = parseFolders(out ?? '', HOME).slice(0, SHOWN_FOLDERS);
            if (folders.length) { // du also "fails" when it can't read one folder
                GLib.mkdir_with_parents(GLib.path_get_dirname(FOLDERS), 0o700);
                GLib.file_set_contents(FOLDERS, JSON.stringify({when: Math.floor(Date.now() / 1000), folders}));
            }
            if (this.isOpen)
                this._showDisk(true);
        });
    }

    _link(text, onClick) {
        const button = new St.Button({style_class: 'glance-link', child: label(text, ''), can_focus: true, x_align: Clutter.ActorAlign.START, y_align: CENTER});
        button.child.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        button.connect('clicked', onClick);
        return button;
    }

    _launch(command) {
        this._menu.close(BoxPointer.PopupAnimation.FULL);
        try {
            Gio.AppInfo.create_from_commandline(command, null, Gio.AppInfoCreateFlags.NONE)
                .launch([], global.create_app_launch_context(0, -1));
        } catch (e) {
            Main.notify(`Couldn’t open ${command}`, e.message);
        }
    }

    destroy() {
        this._cancellable.cancel();
        this._watch(false);
        if (this._powerId)
            this._power.disconnect(this._powerId);
        this._menu.close(BoxPointer.PopupAnimation.NONE);
        // The meters go with their widgets, then the button with the bar.
        if (!this.actor.get_parent())
            this.actor.destroy();
    }
}
