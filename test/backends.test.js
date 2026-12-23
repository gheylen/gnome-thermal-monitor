// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// What every backend owes the rest of the extension, asked of each one in the
// registry, so that a new backend is held to it without writing a test; and the
// worked example in CONTRIBUTING.md, run rather than trusted.

import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {Confidence} from '../src/domain/confidence.js';
import {discoverComponents} from '../src/domain/discovery.js';
import {Monitor} from '../src/domain/monitor.js';
import {NO_THRESHOLDS} from '../src/domain/thresholds.js';
import {DRIVERS} from '../src/hardware/index.js';
import {makeSysfs} from '../src/sysfs/port.js';
import {fakeSysfs, filesIn} from './helpers/fake-sysfs.js';
import {poll} from './helpers/poll.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const LEVELS = new Set(Object.values(Confidence));

/** A sysfs in which every path exists, is bound to `driver`, and says `file.text`. */
const hostile = (driver, file, onRead = () => {}) => makeSysfs({
    readBytes: async path => {
        onRead(path);
        const contents = path.endsWith('/name') && path.includes('hwmon') ? driver : file.text;
        return contents === null ? null : new TextEncoder().encode(contents);
    },
    list: async path => path.split('/').length > 9 ? [] : [
        'cpu0', 'cpu1', 'hwmon0', '0000:00:02.0', 'card0', 'tile0', 'gt0', 'gt1', 'freq0',
        'accel0', 'temp1_input', 'temp1_label', 'reason_thermal', 'reason_prochot',
    ],
    driverOf: async () => driver,
});

/** Kernel driver names a backend looks for.  Add yours here. */
const KERNEL_DRIVERS = ['coretemp', 'k10temp', 'amdgpu', 'xe', 'i915', 'intel_vpu'];

/** Absent hardware yields nothing, and no sysfs content makes a backend throw. */
async function assertContract(driver, kernelDrivers) {
    assert.match(driver.category, /^[a-z]+$/);
    assert.deepEqual(await driver.discover(fakeSysfs()), []);

    const context =
        {packageTempC: null, packageThrottlePointC: null, thresholds: NO_THRESHOLDS};
    const machines = kernelDrivers.flatMap(name =>
        ['', 'nonsense', '-1', '0', '1', '99999999999999999999', null]
            .map(text => hostile(name, {text})));
    const components =
        (await Promise.all(machines.map(sysfs => driver.discover(sysfs)))).flat();
    assert.ok(components.length > 0,
        `${driver.name} was never discovered: is its kernel driver in KERNEL_DRIVERS?`);

    for (const component of components) {
        const {id} = component;
        assert.match(id, new RegExp(`^${driver.category}:[a-z0-9]+(:\\S+)?$`));
        const reading = await component.read();
        assert.equal(component.assess(null, reading, context).level, Confidence.UNKNOWN,
            `${id}: no reading, no claim`);
        for (const previous of [undefined, null, reading]) {
            const {level, summary, detail} =
                component.assess(reading, previous, context);
            assert.ok(LEVELS.has(level), `${id}: ${level}`);
            assert.doesNotMatch(`${summary} ${detail}`, /undefined|NaN|null|Infinity/, id);
        }
    }

    // Hardware that is there, and then cannot be read.
    for (const name of kernelDrivers) {
        const file = {text: '1'};
        const asked = [];
        for (const component of await driver.discover(hostile(name, file, path => asked.push(path)))) {
            for (const text of [null, '', 'nonsense']) {
                file.text = text;
                asked.length = 0;
                const verdict = component.assess(await component.read(), undefined, context);
                assert.equal(verdict.level, Confidence.UNKNOWN,
                    `${component.id} makes "${verdict.summary}" of ${text}`);
                assert.deepEqual(asked.filter((path, i) => asked.indexOf(path) !== i), [],
                    `${component.id} reads a file twice`);
            }
            file.text = '1';
        }
    }
}

for (const driver of DRIVERS)
    test(`${driver.name} honours the backend contract`, async () =>
        await assertContract(driver, KERNEL_DRIVERS));

test('the worked example in CONTRIBUTING.md works as printed', async t => {
    const [rule, adapter] = [...readFileSync(join(root, 'CONTRIBUTING.md'), 'utf8')
        .matchAll(/^```js\n(.*?)^```/gms)].map(match => match[1]);
    const copy = mkdtempSync(join(tmpdir(), 'ttm-example-'));
    t.after(() => rmSync(copy, {recursive: true, force: true}));
    cpSync(join(root, 'src'), join(copy, 'src'), {recursive: true});
    writeFileSync(join(copy, 'package.json'), '{"type": "module"}');
    writeFileSync(join(copy, 'src/domain/mine.js'), rule);
    writeFileSync(join(copy, 'src/hardware/mine.js'), adapter);
    const {default: mine} = await import(pathToFileURL(join(copy, 'src/hardware/mine.js')));

    await assertContract(mine, ['mine']);

    const device = '/sys/devices/platform/mine';
    const files = filesIn(device, {temp1_input: 60_000, temp1_crit: 100_000, throttle_count: 0});
    const sysfs = fakeSysfs({files, links: {[`${device}/driver`]: '../drivers/mine'}});
    const {components} = await discoverComponents([mine], sysfs);
    const monitor = new Monitor(components, {now: () => 0, lingerMs: 0});
    const verdict = async () => (await poll(monitor, NO_THRESHOLDS)).components[0];

    assert.equal((await verdict()).level, Confidence.LOW);
    files[`${device}/temp1_input`] = '95000';
    assert.deepEqual([(await verdict()).level, (await verdict()).detail],
        [Confidence.MEDIUM, '5°C below the throttle point (100°C)']);
    files[`${device}/throttle_count`] = '1';
    assert.equal((await verdict()).level, Confidence.CONFIRMED);
});
