// Run with: gjs -m helpers/test_usage.js
import GLib from 'gi://GLib';
import {driveName, formatSize, parseFolders, parseGpus, programName, stopCommand} from '../lib/usage.js';

let failed = 0;
function check(name, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    failed += !ok;
    print(`${ok ? 'ok' : 'FAILED'} ${name}${ok ? '' : `: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`}`);
}
const run = script => {
    const [, out, , status] = GLib.spawn_sync(null, ['sh', '-c', script], null, GLib.SpawnFlags.SEARCH_PATH, null);
    return [new TextDecoder().decode(out).trim(), status];
};

check('script name', programName('/env/bin/python3.11 -u /home/me/train.py --lr 1'), 'train.py');
check('module name', programName('python -m torch.distributed.run'), 'torch.distributed.run');
check('launcher with a script', programName('python /env/bin/torchrun --n 2 main.py'), 'main.py');
check('plain program', programName('/usr/bin/blender -b'), 'blender');
check('bare python', programName('python3'), 'python3');
check('nothing', programName(''), 'Unknown program');

const sample = `0, NVIDIA GeForce RTX 2080 Ti, 94, 10000, 11264, 71, GPU-a
1, NVIDIA GeForce RTX 2080 Ti, [N/A], 7, 11264, 40, GPU-b
--
me
/dev/nvme0n1p2 1000 900 100 90% /
--
GPU-a,4242,9000,me        3600 python train.py --names a,b
GPU-a,77,50,
`;
const full = parseGpus(sample);
check('two GPUs', full.gpus.map(g => [g.index, g.util, g.programs.length]), [['0', 94, 1], ['1', 0, 0]]);
check('the program', full.gpus[0].programs[0], {pid: 4242, memory: 9000, user: 'me', seconds: 3600, command: 'python train.py --names a,b', name: 'train.py'});
check('user and drive', [full.user, full.disk.free, full.disk.used], ['me', 102400, 0.9]);
const short = parseGpus(sample.split('--\n')[0]);
check('short answer', [short.gpus.length, short.disk], [2, null]);

check('folders', parseFolders('5\t/home/me/a\n20\t/home/me/b c\n25\t/home/me\n', '/home/me').map(f => [f.name, f.size]), [['b c', 20480], ['a', 5120]]);
check('sizes', [91 * 1024 ** 2, 1.25 * 1024 ** 3, 167.4 * 1024 ** 3, 1023.9 * 1024 ** 3, 0].map(formatSize), ['91 MB', '1.3 GB', '167 GB', '1.0 TB', '0 kB']);
check('drive names', [
    ['/media/me/BA1C14691C142345', 1000186314752, 'hard drive'],
    ['/media/me/e5042b8f-ca5e-4a22-ac68-7e69ff648bc4', 1000203091968, 'SSD'],
    ['/media/me/3133-E6CE', 31.9e9, 'USB drive'],
    ['/media/me/Data', 1e12, 'SSD'],
    ['/media/me/DEADBEEF', 2.5e12, 'SSD'],
    ['/media/me/BA1C14691C1423451', 2.5e12, 'SSD'],
].map(d => driveName(...d)), ['1 TB hard drive', '1 TB SSD', '32 GB USB drive', 'Data', 'DEADBEEF', '2.5 TB SSD']);

// Stopping, on two throwaway sleeps: the wrong command line must not match.
const [pid] = run('sleep 61.5 >/dev/null 2>&1 & echo $!');
const alive = () => run(`kill -0 ${pid} 2>/dev/null && ps -o stat= -p ${pid} | grep -qv Z`)[1] === 0;
run(stopCommand({pid, command: "sleep 61.5 'x"}));
check('a different program is left alone', alive(), true);
run(stopCommand({pid, command: 'sleep 61.5'}));
GLib.usleep(200000);
check('the right one stops', alive(), false);
if (failed)
    throw new Error(`${failed} checks failed`);
