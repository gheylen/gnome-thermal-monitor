// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The Gio Sysfs adapter, run under a real GJS runtime against a real directory.
//
// Every other test drives the hardware adapters through an in-memory fake, so
// this is the only place the production read path is exercised.  Run it with
// `make test-gjs` (or `npm run test:gjs`); it needs `gjs` on PATH.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {createSysfs} from '../../src/sysfs/gio.js';
import {FILES, LINKS, contractCases} from '../helpers/port-contract.js';
import {announce, check, deepEqual, finish} from './harness.js';

announce('sysfs-gio');

const cancellable = new Gio.Cancellable();
const gioSysfs = createSysfs(cancellable);

// ── Fixture: the contract's tree, on a real filesystem ────────────────────

const root = GLib.dir_make_tmp('ttm-sysfs-XXXXXX');
const write = (relative, contents) => {
    const path = `${root}/${relative}`;
    GLib.mkdir_with_parents(path.slice(0, path.lastIndexOf('/')), 0o755);
    GLib.file_set_contents(path, contents);
    return path;
};

for (const [relative, contents] of Object.entries(FILES)) write(relative, contents);
// The driver link resolves, as it does on a real machine: /sys/.../driver
// always points at a directory that exists. A dangling one would describe
// a machine that cannot exist.
GLib.mkdir_with_parents(`${root}/drivers/xe`, 0o755);
GLib.mkdir_with_parents(`${root}/nothing-here`, 0o755);
for (const [relative, target] of Object.entries(LINKS))
    Gio.File.new_for_path(`${root}/${relative}`).make_symbolic_link(target, null);

// ── The shared contract ────────────────────────────────────────────────────
//
// The same cases the in-memory fake answers under Node. Every hardware test in
// this project is written against that fake, so a disagreement here means the
// whole suite describes a machine that does not exist — and says nothing,
// because those tests are consistent with each other.

for (const {name, run, expected} of contractCases(root)) {
    const actual = await run(gioSysfs);
    check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ── What only the real adapter can be asked ────────────────────────────────

// A real sysfs attribute reports size 0 but yields contents when read; /proc has
// the same shape, so it stands in for one here.
check('readText copes with a zero-sized kernel file',
    (await gioSysfs.readText('/proc/version') ?? '').startsWith('Linux'));

// A directory the fake cannot represent: one that exists and holds nothing.
deepEqual('list on an empty directory returns an empty array',
    await gioSysfs.list(`${root}/nothing-here`), []);

// A directory is read in batches.
const many = Array.from({length: 250}, (_, i) => `cpu${i}`);
for (const name of many) write(`many/${name}`, '');
deepEqual('list reads a directory longer than one batch', await gioSysfs.list(`${root}/many`), many);

// The shell draws at `CLUTTER_PRIORITY_REDRAW`, which is 150. As long as it has something
// to draw, no answer may come in between.
const drawUntil = GLib.get_monotonic_time() + 100_000;
let drawing = true;
GLib.idle_add(150, () => {
    drawing = GLib.get_monotonic_time() < drawUntil;
    return drawing;
});
await gioSysfs.readText(`${root}/device/name`);
check('a read lets the shell draw first', !drawing);

// What extension.js relies on at teardown: nothing rejects, and nothing is left waiting or
// open. The pause lets the files be opened before the cancel, and their answers come after.
const openFiles = async () => (await createSysfs(new Gio.Cancellable()).list('/proc/self/fd')).length;
const openBefore = await openFiles();
const locked = new Gio.Cancellable();
const lockedSysfs = createSysfs(locked);
const abandoned = Array.from({length: 20}, () =>
    [lockedSysfs.readText(`${root}/device/name`), lockedSysfs.list(`${root}/many`)]).flat();
GLib.usleep(100_000);
locked.cancel();
await Promise.all(abandoned);
deepEqual('a cancelled read leaves no file open', await openFiles(), openBefore);

const inFlight = [
    gioSysfs.readText(`${root}/device/name`),
    gioSysfs.list(`${root}/cpu`),
    gioSysfs.driverOf(`${root}/device`),
];
cancellable.cancel();
deepEqual('a cancelled read answers like missing data', await Promise.all(inFlight), [null, [], null]);
deepEqual('and so does one that starts afterwards', await Promise.all([
    gioSysfs.readText(`${root}/device/name`), gioSysfs.list(`${root}/cpu`),
    gioSysfs.driverOf(`${root}/device`),
]), [null, [], null]);

// ── Teardown ───────────────────────────────────────────────────────────────

const remove = path => {
    const file = Gio.File.new_for_path(path);
    const info = file.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const iterator = file.enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let child;
        while ((child = iterator.next_file(null)) !== null)
            remove(`${path}/${child.get_name()}`);
        iterator.close(null);
    }
    file.delete(null);
};
remove(root);

finish('gjs');
