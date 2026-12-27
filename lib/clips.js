// The clipboard history's rules, free of GNOME Shell so they can be tested:
// gjs -m helpers/test_clips.js
//
// A clip is {text} or a PNG picture, {bytes, width, height} (a GLib.Bytes).

export const KEEP = 10;
export const LONGEST = 100000; // characters; longer texts aren't kept
export const PICTURES_MAX = 60 * 1024 * 1024; // bytes, all kept pictures together

const SHOWN = 60; // characters of a text in the list

export function same(a, b) {
    if (a.bytes || b.bytes)
        return Boolean(a.bytes && b.bytes && a.bytes.equal(b.bytes));
    return a.text === b.text;
}

// The history with `clip` as its newest entry: once each, the last KEEP, and
// no older pictures than fit in PICTURES_MAX.
export function withClip(history, clip) {
    let room = PICTURES_MAX;
    return [clip, ...history.filter(c => !same(c, clip))].slice(0, KEEP).filter(c => {
        if (!c.bytes)
            return true;
        room -= c.bytes.get_size();
        return room >= 0;
    });
}

// [width, height] from the first 24 bytes of a PNG, or null if it isn't one.
export function pngSize(head) {
    if (head.length < 24 || [0x89, 0x50, 0x4e, 0x47].some((b, i) => head[i] !== b))
        return null;
    const view = new DataView(head.buffer, head.byteOffset);
    return [view.getUint32(16), view.getUint32(20)];
}

// The size of a width×height picture made to fit in the given box, never enlarged.
export function fit(width, height, maxWidth, maxHeight) {
    const by = Math.min(1, maxWidth / width, maxHeight / height);
    return [Math.max(1, Math.round(width * by)), Math.max(1, Math.round(height * by))];
}

export function labelOf(clip) {
    if (clip.bytes)
        return `Picture ${clip.width}×${clip.height}`;
    const line = clip.text.replace(/\s+/g, ' ').trim();
    return line.length > SHOWN ? `${line.slice(0, SHOWN - 1)}…` : line;
}

export function matches(clip, query) {
    return (clip.bytes ? labelOf(clip) : clip.text).toLowerCase().includes(query.trim().toLowerCase());
}

// Pinned texts as saved, or null if the file isn't what we write.
export function parsePins(json) {
    try {
        const pins = JSON.parse(json);
        return Array.isArray(pins) && pins.every(p => typeof p === 'string') ? pins.map(text => ({text})) : null;
    } catch {
        return null;
    }
}
