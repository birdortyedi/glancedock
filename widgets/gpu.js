import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {GPU_DETAILS, GPU_QUERY, parseGpus} from '../lib/usage.js';
import {setText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

const LOCAL_EVERY = 3; // seconds
const REMOTE_EVERY = 30;
const SSH_TIMEOUT = 15; // give up on a machine that hangs
// A GPU counts as free when it's nearly idle and nearly empty.
const watched = new Set(); // machines to say when a GPU frees up on; kept while the bar rebuilds
export const isFree = g => g.util < 10 && g.used / g.total < 0.1;

// Your GPUs at a glance: this computer plus the SSH machines in Preferences.
// The bar shows a thin bar per GPU (its load) and how many are free; click
// for the machine panel, which also shows the programs on each GPU.
export class GpuWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        this._cancellable = new Gio.Cancellable();
        const remotes = ctx.settings.get_strv('gpu-hosts').map(h => h.trim()).filter(Boolean);
        this._machines = [{name: GLib.get_host_name(), cmd: GPU_QUERY, local: true},
            ...remotes.map(host => ({name: host, cmd: ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, `sh -c ${GLib.shell_quote(GPU_DETAILS)}`]}))];
        this._machines.forEach(m => Object.assign(m, {gpus: [], offline: false, busy: false}));

        const box = new St.BoxLayout({style_class: 'glance-item'});
        box.add_child(new St.Label({text: 'gpu', style_class: 'glance-caption glance-beside', y_align: Clutter.ActorAlign.CENTER}));
        this._strip = new St.BoxLayout({style_class: 'glance-strip', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._strip);
        this._free = new St.Label({style_class: 'glance-value glance-num', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._free);
        box.visible = false;
        this.actor = box;
        ctx.machine.gpus = this;
        ctx.machine.add(this.actor, () => (this.actor.visible ? this._summary() : null));

        this.every(LOCAL_EVERY, () => this._poll(this._machines[0]));
        if (remotes.length)
            this.every(REMOTE_EVERY, () => this._machines.slice(1).forEach(m => this._poll(m)));
    }

    get machines() {
        return this._machines.filter(m => !m.missing);
    }

    isWatched(m) {
        return watched.has(m.name);
    }

    toggleWatch(m) {
        if (!watched.delete(m.name))
            watched.add(m.name);
    }

    // Once, when a GPU that was busy is free on a machine you asked about.
    _tellIfFree(m, wasFree, known) {
        const freed = known && m.gpus.find(g => isFree(g) && !wasFree.includes(g.uuid));
        if (freed && watched.delete(m.name))
            Main.notify('A GPU is free', `GPU ${freed.index} on ${m.local ? 'this computer' : m.name}`);
    }

    // Reads every machine now, with the programs on this computer's GPUs too.
    refresh() {
        this._machines.forEach(m => this._poll(m));
    }

    _poll(m) {
        if (m.busy || m.missing)
            return;
        m.busy = true;
        let proc;
        try {
            const cmd = m.local && this.ctx.machine.isOpen ? ['sh', '-c', GPU_DETAILS] : m.cmd;
            proc = Gio.Subprocess.new(cmd, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch {
            m.busy = false;
            m.missing = m.local; // no nvidia-smi here
            m.offline = !m.local;
            this._render();
            return;
        }
        m.proc = proc;
        let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SSH_TIMEOUT, () => {
            timer = 0; // it fired, so there's nothing left to remove
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
            if (timer)
                GLib.source_remove(timer);
            m.proc = null;
            m.busy = false;
            try {
                const [, stdout] = p.communicate_utf8_finish(res);
                m.offline = !p.get_successful();
                if (!m.offline) {
                    const known = m.gpus.length > 0; // the first reading says nothing about before
                    const wasFree = m.gpus.filter(isFree).map(g => g.uuid);
                    Object.assign(m, parseGpus(stdout));
                    this._tellIfFree(m, wasFree, known);
                }
            } catch {
                return; // cancelled: the widget is gone
            }
            this._render();
        });
    }

    _all() {
        return this._machines.flatMap(m => (m.offline ? [] : m.gpus));
    }

    _summary() {
        const all = this._all();
        const offline = this._machines.filter(m => m.offline && !m.missing).map(m => `${m.name} is offline`);
        return [`${all.filter(isFree).length} of ${all.length} GPUs free`, ...offline].join('\n');
    }

    _render() {
        if (!this.actor)
            return;
        this._strip.destroy_all_children();
        this._machines.forEach((m, i) => {
            if (m.missing)
                return;
            if (i > 0)
                this._strip.add_child(new St.Widget({style_class: 'glance-strip-gap'}));
            for (const g of m.offline ? [null] : m.gpus)
                this._strip.add_child(gpuBar(g));
        });
        const all = this._all();
        const free = all.filter(isFree).length;
        setText(this._free, all.length ? `${free}/${all.length}` : '');
        this._free[free ? 'add_style_class_name' : 'remove_style_class_name']('glance-accent');
        this.actor.visible = this._machines.some(m => !m.missing);
        this.ctx.machine.gpusChanged();
    }

    destroy() {
        this._cancellable.cancel();
        this._machines.forEach(m => m.proc?.force_exit()); // don't leave ssh running
        super.destroy();
    }
}

// A thin vertical bar filled to the GPU's load; a dashed stub when offline.
function gpuBar(g) {
    // As in lib/bar.js: the fill must expand to sit at the bottom, the track must not.
    const track = new St.Widget({style_class: 'glance-strip-bar', layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: false});
    if (!g) {
        track.add_style_class_name('glance-offline');
        return track;
    }
    const fill = new St.Widget({style_class: 'glance-strip-fill', y_align: Clutter.ActorAlign.END, x_expand: true, y_expand: true});
    if (g.temp >= 85)
        fill.add_style_class_name('glance-crit');
    else if (isFree(g))
        fill.add_style_class_name('glance-idle');
    track.add_child(fill);
    track.connect('notify::height', () => {
        if (track.get_stage()) // not while being torn down
            fill.height = Math.max(2, Math.round(track.height * g.util / 100));
    });
    return track;
}
