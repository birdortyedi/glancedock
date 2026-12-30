import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {readText} from './files.js';

const UID = new Gio.Credentials().get_unix_user();
const SESSION = `/sys/fs/cgroup/user.slice/user-${UID}.slice/user@${UID}.service`;

export const GB = 1024 ** 3;

// --- CPU, memory and temperature of this computer

export function cpuTimes() {
    const line = readText('/proc/stat')?.split('\n', 1)[0];
    if (!line?.startsWith('cpu '))
        return null;
    // user nice system idle iowait irq softirq steal
    const v = line.trim().split(/\s+/).slice(1, 9).map(Number);
    return {idle: v[3] + v[4], total: v.reduce((a, b) => a + b, 0)};
}

// Sizes in kB.
export function memory() {
    const text = readText('/proc/meminfo');
    const get = key => Number(text?.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))?.[1]);
    const total = get('MemTotal');
    return total ? {total, available: get('MemAvailable')} : null;
}

let sensor; // the CPU's temperature file, looked up once; null without one
export function cpuTemperature() {
    if (sensor === undefined) {
        const dir = children('/sys/class/hwmon').map(name => `/sys/class/hwmon/${name}`)
            .find(path => /^(coretemp|k10temp|zenpower|cpu_thermal)$/.test(readText(`${path}/name`)?.trim()));
        sensor = dir ? `${dir}/temp1_input` : null;
    }
    const value = sensor && Number(readText(sensor));
    return value ? Math.round(value / 1000) : null;
}

// --- What each app uses. systemd keeps every app, and every terminal tab, in
// a group of its own with all its processes, so a browser counts as one.

function children(path) {
    const names = [];
    try {
        const list = Gio.File.new_for_path(path).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = list.next_file(null));)
            names.push(info.get_name());
        list.close(null);
    } catch {
        // gone in the meantime, or not there at all
    }
    return names;
}

function groups(dir) {
    return children(dir).flatMap(name => {
        const path = `${dir}/${name}`;
        return name.endsWith('.slice') ? groups(path) : /\.(scope|service)$/.test(name) ? [path] : [];
    });
}

// Map of group path -> {cpu (microseconds so far), memory (bytes)}. Memory
// leaves out cached files, which the system takes back when it needs room.
export function sampleGroups() {
    const found = new Map();
    for (const path of [...groups(`${SESSION}/app.slice`), ...groups(`${SESSION}/session.slice`)]) {
        const stat = readText(`${path}/memory.stat`) ?? '';
        const bytes = key => Number(stat.match(new RegExp(`^${key} (\\d+)`, 'm'))?.[1] ?? 0);
        const cpu = Number(readText(`${path}/cpu.stat`)?.match(/usage_usec (\d+)/)?.[1] ?? 0);
        found.set(path, {cpu, memory: bytes('anon') + bytes('shmem')});
    }
    return found;
}

// The group a process is in, or null.
export function groupOf(pid) {
    const path = readText(`/proc/${pid}/cgroup`)?.match(/^0::(.*)$/m)?.[1];
    return path ? `/sys/fs/cgroup${path}` : null;
}

// The command line of the group's largest process.
export function mainCommand(group) {
    const pids = (readText(`${group}/cgroup.procs`) ?? '').split('\n').filter(Boolean);
    const size = pid => Number(readText(`/proc/${pid}/statm`)?.split(' ')[1] ?? 0);
    const top = pids.sort((a, b) => size(b) - size(a))[0];
    return top ? (readText(`/proc/${top}/cmdline`) ?? '').replaceAll('\0', ' ').trim() : '';
}

// "python -u /home/me/train.py --lr 1" is "train.py", "/usr/bin/foo -x" is "foo".
export function programName(command) {
    const words = command.trim().split(/\s+/);
    const base = word => word.split('/').pop();
    if (/^(python|pypy)[\d.]*$/.test(base(words[0]))) {
        const script = words.slice(1).find(w => w.endsWith('.py'));
        const module = words[words.indexOf('-m') + 1];
        if (script || words.includes('-m'))
            return base(script ?? module ?? words[0]);
    }
    return base(words[0]) || 'Unknown program';
}

// --- GPUs, from nvidia-smi here or over SSH

const FIELDS = 'index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,uuid';
export const GPU_QUERY = ['nvidia-smi', `--query-gpu=${FIELDS}`, '--format=csv,noheader,nounits'];
// The same plus who is logged in, the main drive, and the programs on each GPU.
export const GPU_DETAILS = `${GPU_QUERY.join(' ')} || exit 1; echo --; id -un; df -Pk / | tail -n 1; echo --; ` +
    'nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits | ' +
    'while IFS=", " read -r uuid pid mem; do echo "$uuid,$pid,$mem,$(ps -o user:32=,etimes=,args= -p "$pid")"; done';

// {gpus: [{..., programs}]}, and with GPU_DETAILS also {user, disk}.
export function parseGpus(stdout) {
    const [cards, about = '', programs = ''] = stdout.split(/^--\n/m);
    const gpus = cards.trim().split('\n').filter(Boolean).map(line => {
        const [index, name, util, used, total, temp, uuid] = line.split(',').map(s => s.trim());
        return {index, name, util: Number(util) || 0, used: Number(used), total: Number(total), temp: Number(temp), uuid, programs: []};
    });
    for (const line of programs.split('\n')) {
        const [, uuid, pid, mem, user, seconds, command] = line.match(/^([^,]+),(\d+),([^,]*),\s*(\S+)\s+(\d+)\s+(.*)$/) ?? [];
        gpus.find(g => g.uuid === uuid)?.programs.push({
            pid: Number(pid), memory: Number(mem) || 0, user, seconds: Number(seconds), command, name: programName(command),
        });
    }
    const [user, df] = about.trim().split('\n');
    const [, size, , free] = (df ?? '').trim().split(/\s+/).map(Number);
    return {gpus, user, disk: size ? {size: size * 1024, free: free * 1024, used: 1 - free / size} : null};
}

// Asks a program to finish, only if that number is still the same program.
export function stopCommand({pid, command}) {
    return `[ "$(ps -o args= -p ${Number(pid)})" = ${GLib.shell_quote(command)} ] && kill ${Number(pid)}`;
}

// --- Disk

// `du` output (kB, path) as the largest folders under `home`, largest first.
export function parseFolders(stdout, home) {
    return stdout.split('\n').map(line => line.split('\t'))
        .filter(([, path]) => path && path !== home)
        .map(([size, path]) => ({path, name: path.slice(home.length + 1), size: Number(size) * 1024}))
        .sort((a, b) => b.size - a.size);
}

export function formatSize(bytes) {
    const units = ['kB', 'MB', 'GB', 'TB'];
    let [n, i] = [bytes / 1024, 0];
    while (n >= 999.5 && i < 3) {
        n /= 1024;
        i++;
    }
    return `${n < 9.95 && i > 1 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

// A drive's own name (its folder's), or what it is when it has none: then the
// folder is named after its ID. In the units drives are sold in: "1 TB SSD".
const DRIVE_ID = /^([0-9A-F]{16}|[0-9A-F]{4}-[0-9A-F]{4}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})\d?$/;

export function driveName(path, bytes, kind) {
    const name = path.split('/').pop();
    if (!DRIVE_ID.test(name))
        return name;
    const gb = Math.round(bytes / 1e9);
    return `${gb < 1000 ? `${gb} GB` : `${Number((gb / 1000).toFixed(1))} TB`} ${kind}`;
}
