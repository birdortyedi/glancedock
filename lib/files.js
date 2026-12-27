// Kept apart from utils.js so the tests can load it outside GNOME Shell.
import GLib from 'gi://GLib';

const decoder = new TextDecoder();

export function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch {
        return null;
    }
}
