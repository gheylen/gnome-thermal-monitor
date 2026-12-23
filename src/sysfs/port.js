// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The Sysfs port: the one outbound dependency a hardware adapter may have. Its
// promises never reject, and it lists in a stable order.

/**
 * @typedef {object} SysfsPrimitives  The three operations an adapter must supply.
 * @property {(path: string) => Promise<Uint8Array|null>} readBytes
 *   Whole-file contents.  `null` if absent or unreadable.
 * @property {(path: string) => Promise<string[]>} list
 *   Entry names directly under `path`.  `[]` if absent or unreadable.
 * @property {(path: string) => Promise<string|null>} driverOf
 *   Basename of the `driver` symlink under a device directory, or `null`.
 *
 * @typedef {SysfsPrimitives & {readText: (path: string) => Promise<string|null>,
 *           readInt: (path: string) => Promise<number|null>}} Sysfs
 *   The port as adapters see it. `readText` is trimmed, and `null` for bytes that are
 *   not UTF-8. `list` is in natural order (`cpu2` before `cpu10`).
 */

// Strict: a lenient decoder would turn bytes that are not text into a string.
const decoder = new TextDecoder('utf-8', {fatal: true});

/**
 * @param {Uint8Array|null} bytes
 * @returns {string|null}
 */
function textOf(bytes) {
    if (bytes === null) return null;
    try {
        return decoder.decode(bytes).trim();
    } catch {
        return null;
    }
}

/**
 * Parse a sysfs integer. Strict: anything but a bare decimal number is missing
 * data, not a value to guess at.
 *
 * @param {string|null} text
 * @returns {number|null}
 */
export function parseInteger(text) {
    if (text === null) return null;
    const trimmed = text.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) ? value : null;
}

/**
 * Natural order: `cpu2` before `cpu10`. The kernel promises none, and adapters
 * number components by it.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function naturalCompare(a, b) {
    const chunks = s => s.match(/\d+|\D+/g) ?? [];
    const left = chunks(a), right = chunks(b);
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
        const l = left[i], r = right[i];
        const bothNumeric = /^\d/.test(l) && /^\d/.test(r);
        if (bothNumeric) {
            const diff = Number(l) - Number(r);
            if (diff !== 0) return Math.sign(diff);
            // Equal in value, not in spelling: `cpu01` beside `cpu1`.
            if (l !== r) return l < r ? -1 : 1;
        } else if (l !== r) {
            return l < r ? -1 : 1;
        }
    }
    return Math.sign(left.length - right.length);
}

/**
 * Build a Sysfs port from its three primitives.
 *
 * @param {SysfsPrimitives} primitives
 * @returns {Sysfs}
 */
export function makeSysfs({readBytes, list, driverOf}) {
    const readText = async path => textOf(await readBytes(path));
    return Object.freeze({
        readBytes,
        readText,
        driverOf,
        list: async path => [...await list(path)].sort(naturalCompare),
        readInt: async path => parseInteger(await readText(path)),
    });
}
