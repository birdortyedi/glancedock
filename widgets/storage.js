import Gio from 'gi://Gio';

import {BarStat} from '../lib/bar.js';
import {formatSize} from '../lib/usage.js';
import {levelFor, readText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

// The fullest real drive as a meter.
export class StorageWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        this._drives = [];
        this._stat = new BarStat('disk');
        this.actor = this._stat.actor;
        ctx.machine.add(this.actor, () => this._drives.map(summary).join('\n'));
        this.every(60, () => this._update());
    }

    _update() {
        this._drives = drives();
        const top = this._drives[0];
        this.actor.visible = Boolean(top);
        if (!top)
            return;
        this._stat.set(top.used, String(Math.round(top.used * 100)), levelFor(top.used));
        this._stat.caption.text = top.path === '/' ? 'disk' : top.path.split('/').pop();
    }
}

function summary(d) {
    return `${formatSize(d.free)} free on ${d.path === '/' ? 'the disk' : d.path}`;
}

// Real drives, fullest first.
export function drives() {
    return mounts().map(({dev, path}) => {
        try {
            const info = Gio.File.new_for_path(path)
                .query_filesystem_info('filesystem::size,filesystem::free', null);
            const size = info.get_attribute_uint64('filesystem::size');
            const free = info.get_attribute_uint64('filesystem::free');
            return size ? {dev, path, size, free, used: 1 - free / size} : null;
        } catch {
            return null;
        }
    }).filter(Boolean).sort((a, b) => b.used - a.used);
}

// Mount points of real block devices, one per device, skipping boot and snap mounts.
function mounts() {
    const seen = new Set();
    const found = [];
    for (const line of (readText('/proc/mounts') ?? '').split('\n')) {
        const [dev, path] = line.split(' ');
        if (!dev?.startsWith('/dev/') || dev.startsWith('/dev/loop') || seen.has(dev) ||
            /^\/(boot|snap|var\/snap)(\/|$)/.test(path))
            continue;
        seen.add(dev);
        found.push({dev, path: path.replace(/\\040/g, ' ')});
    }
    return found;
}
