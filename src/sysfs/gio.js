// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Gio adapter for the Sysfs port, and the only module in the read path that imports
// `gi://`. The reads are asynchronous because some attributes take a lock or wait for
// the hardware, and the shell must not wait with them.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {makeSysfs} from './port.js';

Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.InputStream.prototype, 'close_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');

const BATCH = 100;

/** Every attribute read here is at most a page long. */
const MAX_BYTES = 4096;

/** Below drawing (`CLUTTER_PRIORITY_REDRAW`), so that a frame need not wait for a poll. */
const PRIORITY = GLib.PRIORITY_DEFAULT_IDLE;

/**
 * Opening is not cancelled: Gio would drop the open file, and it would stay open until
 * the garbage collector finds it. The first read after it is.
 */
const OPENING = null;

/**
 * @param {Gio.Cancellable} cancellable  Ends every read in flight. A cancelled read
 *   answers like a missing file, so ask the cancellable before believing one.
 * @returns {import('./port.js').Sysfs}
 */
export function createSysfs(cancellable) {
    async function readBytes(path) {
        try {
            const file = await Gio.File.new_for_path(path).read_async(PRIORITY, OPENING);
            try {
                const bytes = await file.read_bytes_async(MAX_BYTES, PRIORITY, cancellable);
                return bytes.toArray();
            } finally {
                await file.close_async(PRIORITY, null);
            }
        } catch {
            return null;
        }
    }

    async function list(path) {
        try {
            const names = [];
            const entries = await Gio.File.new_for_path(path).enumerate_children_async(
                Gio.FILE_ATTRIBUTE_STANDARD_NAME, Gio.FileQueryInfoFlags.NONE,
                PRIORITY, OPENING);
            try {
                let batch;
                do {
                    batch = await entries.next_files_async(BATCH, PRIORITY, cancellable);
                    names.push(...batch.map(info => info.get_name()));
                } while (batch.length > 0);
                return names;
            } finally {
                await entries.close_async(PRIORITY, null);
            }
        } catch {
            return [];
        }
    }

    async function driverOf(devicePath) {
        try {
            const info = await Gio.File.new_for_path(`${devicePath}/driver`).query_info_async(
                Gio.FILE_ATTRIBUTE_STANDARD_SYMLINK_TARGET, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                PRIORITY, cancellable);
            return (info.get_symlink_target() ?? '').split('/').pop() || null;
        } catch {
            return null;
        }
    }

    return makeSysfs({readBytes, list, driverOf});
}
