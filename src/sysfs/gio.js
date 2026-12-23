// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Gio adapter for the Sysfs port, and the only module in the read path that imports
// `gi://`. The reads are asynchronous because some attributes take a lock or wait for
// the hardware, and the shell must not wait with them.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {makeSysfs} from './port.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');

const BATCH = 100;

// Strict: a lenient decoder would turn bytes that are not text into a string.
const decoder = new TextDecoder('utf-8', {fatal: true});

/**
 * @param {Gio.Cancellable} cancellable  Ends every read in flight. A cancelled read
 *   answers like a missing file, so ask the cancellable before believing one.
 * @returns {import('./port.js').Sysfs}
 */
export function createSysfs(cancellable) {
    async function readText(path) {
        try {
            const [bytes] = await Gio.File.new_for_path(path).load_contents_async(cancellable);
            return decoder.decode(bytes).trim();
        } catch {
            return null;
        }
    }

    async function list(path) {
        try {
            const names = [];
            const entries = await Gio.File.new_for_path(path).enumerate_children_async(
                Gio.FILE_ATTRIBUTE_STANDARD_NAME, Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, cancellable);
            let batch;
            do {
                batch = await entries.next_files_async(BATCH, GLib.PRIORITY_DEFAULT, cancellable);
                names.push(...batch.map(info => info.get_name()));
            } while (batch.length > 0);
            await entries.close_async(GLib.PRIORITY_DEFAULT, cancellable);
            return names;
        } catch {
            return [];
        }
    }

    async function driverOf(devicePath) {
        try {
            const info = await Gio.File.new_for_path(`${devicePath}/driver`).query_info_async(
                Gio.FILE_ATTRIBUTE_STANDARD_SYMLINK_TARGET, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                GLib.PRIORITY_DEFAULT, cancellable);
            return (info.get_symlink_target() ?? '').split('/').pop() || null;
        } catch {
            return null;
        }
    }

    return makeSysfs({readText, list, driverOf});
}
