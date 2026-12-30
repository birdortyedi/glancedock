import Gio from 'gi://Gio';

import {BarStat} from '../lib/bar.js';
import {driveName, formatSize} from '../lib/usage.js';
import {levelFor, readText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

// How full the main disk is, as a meter; the other drives are in the hover text
// and the machine panel.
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
        const main = this._drives.find(d => d.path === '/');
        this.actor.visible = Boolean(main);
        if (main)
            this._stat.set(main.used, String(Math.round(main.used * 100)), levelFor(main.used));
    }
}

function summary(d) {
    return `${formatSize(d.free)} free on ${d.path === '/' ? 'the disk' : d.name}`;
}

// What a drive is, from the disk its partition sits on.
function describe(dev, path) {
    const block = `/sys/class/block/${dev.split('/').pop()}`;
    const is = file => readText(`${block}/../${file}`)?.trim() === '1';
    const kind = is('removable') ? 'USB drive' : is('queue/rotational') ? 'hard drive' : 'SSD';
    return driveName(path, Number(readText(`${block}/size`)) * 512, kind);
}

// Real drives: the main disk, then the fullest first.
export function drives() {
    return mounts().map(({dev, path}) => {
        try {
            const info = Gio.File.new_for_path(path)
                .query_filesystem_info('filesystem::size,filesystem::free', null);
            const size = info.get_attribute_uint64('filesystem::size');
            const free = info.get_attribute_uint64('filesystem::free');
            return size ? {name: path === '/' ? 'Disk' : describe(dev, path), path, free, used: 1 - free / size} : null;
        } catch {
            return null;
        }
    }).filter(Boolean).sort((a, b) => (b.path === '/') - (a.path === '/') || b.used - a.used);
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
