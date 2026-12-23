// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The Sysfs port — the one outbound dependency a hardware adapter may have.
// Production wires in src/sysfs/gio.js, tests an in-memory fake
// (test/helpers/fake-sysfs.js). It never throws, and lists in a stable order.

/**
 * @typedef {object} SysfsPrimitives  The three operations an adapter must supply.
 * @property {(path: string) => string|null} readText
 *   Whole-file contents, trimmed.  `null` if absent, unreadable, or not UTF-8.
 * @property {(path: string) => string[]} list
 *   Entry names directly under `path`.  `[]` if absent or unreadable.
 * @property {(path: string) => string|null} driverOf
 *   Basename of the `driver` symlink under a device directory, or `null`.
 *
 * @typedef {SysfsPrimitives & {readInt: (path: string) => number|null}} Sysfs
 *   The port as adapters see it.  `list` is additionally guaranteed to be
 *   sorted in natural order (`cpu2` before `cpu10`).
 */

/**
 * Parse a sysfs integer. Strict: anything but a bare decimal number is missing
 * data, not a value to guess at.
 *
 * @param {string|null|undefined} text
 * @returns {number|null}
 */
export function parseInteger(text) {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) ? value : null;
}

/**
 * Natural order: `cpu2` before `cpu10`. The kernel promises no order, and
 * adapters index into the result across polls.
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
export function makeSysfs({readText, list, driverOf}) {
    return Object.freeze({
        readText,
        driverOf,
        list: path => [...list(path)].sort(naturalCompare),
        readInt: path => parseInteger(readText(path)),
    });
}
