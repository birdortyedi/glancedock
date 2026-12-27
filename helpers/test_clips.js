// Checks for lib/clips.js. Run: gjs -m helpers/test_clips.js
import GLib from 'gi://GLib';

import {KEEP, PICTURES_MAX, fit, labelOf, matches, parsePins, pngSize, withClip} from '../lib/clips.js';

function eq(got, want, what) {
    if (JSON.stringify(got) !== JSON.stringify(want))
        throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    print(`ok  ${what}`);
}

const texts = h => h.map(c => c.text ?? 'pic');
const t = text => ({text});
const pic = (size, fill = 1) => ({bytes: new GLib.Bytes(new Uint8Array(size).fill(fill)), width: 8, height: 4});

eq(texts(withClip([t('a'), t('b')], t('b'))), ['b', 'a'], 'copying again moves it to the top');
eq(withClip(Array.from({length: KEEP}, (_, i) => t(`${i}`)), t('new')).length, KEEP, 'keeps only the last ones');
eq(texts(withClip([pic(9), t('a')], pic(9))), ['pic', 'a'], 'the same picture is kept once');
eq(texts(withClip([pic(9), t('a')], pic(9, 2))), ['pic', 'pic', 'a'], 'different pictures are both kept');
const half = PICTURES_MAX / 2;
eq(texts(withClip([pic(half, 2), t('a'), pic(half, 3)], pic(half))), ['pic', 'pic', 'a'], 'the oldest picture gives way');

const png = new Uint8Array(24);
png.set([0x89, 0x50, 0x4e, 0x47]);
png.set([0, 0, 7, 128], 16);
png.set([0, 0, 4, 56], 20);
eq(pngSize(png), [1920, 1080], 'reads a PNG’s size');
eq(pngSize(new Uint8Array(24)), null, 'refuses what isn’t a PNG');
eq(pngSize(new Uint8Array(3)), null, 'refuses a cut-off picture');
eq(pngSize(new GLib.Bytes(png).toArray()), [1920, 1080], 'reads it from GLib.Bytes');
eq([fit(1600, 900, 112, 64), fit(100, 4000, 112, 64), fit(16, 16, 112, 64)], [[112, 63], [2, 64], [16, 16]], 'pictures keep their shape');

eq(labelOf(t(`  two\n lines ${'x'.repeat(80)}`)).length, 60, 'long texts are shortened');
eq([matches(t('Hello World'), ' world '), matches(t('Hello'), 'bye'), matches(pic(1), 'pict')], [true, false, true], 'search');
eq(parsePins('["a"]'), [t('a')], 'reads pins');
eq([parsePins('{"a":1}'), parsePins('[1]'), parsePins('')], [null, null, null], 'refuses a damaged pins file');
