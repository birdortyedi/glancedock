import Gio from 'gi://Gio';
import St from 'gi://St';

import {BarStat} from '../lib/bar.js';
import {cpuTimes, memory} from '../lib/usage.js';
import {levelFor, readText} from '../lib/utils.js';
import {Widget} from '../lib/widget.js';

const SUPPLY = '/sys/class/power_supply';

export class SystemWidget extends Widget {
    constructor(ctx) {
        super(ctx);
        this.actor = new St.BoxLayout({style_class: 'glance-meters'});
        this._cpu = this._add(new BarStat('cpu'));
        this._ram = this._add(new BarStat('ram'));
        this._batteryDir = findBattery();
        this._battery = this._batteryDir ? this._add(new BarStat('battery')) : null;
        this._lastCpu = null;
        this._details = '';
        ctx.machine.add(this.actor, () => this._details);
        this.every(2, () => this._update());
    }

    _add(stat) {
        this.actor.add_child(stat.actor);
        return stat;
    }

    _update() {
        const lines = [];
        const cpu = cpuTimes();
        if (cpu && this._lastCpu) {
            const total = cpu.total - this._lastCpu.total;
            const f = total > 0 ? 1 - (cpu.idle - this._lastCpu.idle) / total : 0;
            this._cpu.set(f, String(Math.round(f * 100)), levelFor(f));
            this.ctx.machine.record('cpu', f);
        }
        this._lastCpu = cpu;

        const mem = memory();
        if (mem) {
            const f = 1 - mem.available / mem.total;
            this._ram.set(f, String(Math.round(f * 100)), levelFor(f));
            this.ctx.machine.record('ram', f);
            const gb = (kb, digits) => (kb / 1048576).toFixed(digits);
            lines.push(`${gb(mem.total - mem.available, 1)} of ${gb(mem.total, 0)} GB of memory used`);
        }

        if (this._battery) {
            const capacity = readText(`${this._batteryDir}/capacity`);
            if (capacity) {
                const pct = Number(capacity);
                const status = readText(`${this._batteryDir}/status`)?.trim() ?? '';
                const charging = status === 'Charging';
                let level = 'ok';
                if (!charging && pct <= 15)
                    level = 'crit';
                else if (!charging && pct <= 30)
                    level = 'warn';
                this._battery.set(pct / 100, charging ? `${pct}⚡` : String(pct), level);
                lines.push(`Battery ${pct}%${status ? `, ${status.toLowerCase()}` : ''}`);
            }
        }
        this._details = lines.join('\n');
    }
}

// First system battery (scope "Device" means a mouse or headset battery).
function findBattery() {
    try {
        const children = Gio.File.new_for_path(SUPPLY).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info, found = null;
        while (!found && (info = children.next_file(null))) {
            const dir = `${SUPPLY}/${info.get_name()}`;
            if (readText(`${dir}/type`)?.trim() === 'Battery' &&
                readText(`${dir}/scope`)?.trim() !== 'Device')
                found = dir;
        }
        children.close(null);
        return found;
    } catch {
        return null;
    }
}
