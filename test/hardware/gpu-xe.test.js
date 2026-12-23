// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Intel Xe GPU adapter, against a described Lunar Lake-style device.

import assert from 'node:assert/strict';
import {test} from 'node:test';

import driver from '../../src/hardware/gpu-xe.js';
import {fakeSysfs, filesIn} from '../helpers/fake-sysfs.js';

const DEVICE = '/sys/bus/pci/devices/0000:00:02.0';

/** One GT's worth of sysfs: frequency nodes, idle state, throttle registers. */
function gt(path, {
    engines = ['rcs', 'bcs', 'ccs'], act = 1500, cur = 1500, max = 2000, rp0 = 2000,
    idle = 'gt-c0', status = 0, thermal = 0, prochot = 0, reasons = null,
} = {}) {
    return {
        ...filesIn(`${path}/freq0`, {
            act_freq: act, cur_freq: cur, max_freq: max, rp0_freq: rp0, rpn_freq: 300,
        }),
        ...filesIn(`${path}/freq0/throttle`, reasons ?? {
            status, reason_thermal: thermal, reason_prochot: prochot,
        }),
        ...filesIn(`${path}/gtidle`, {name: 'guarded', idle_status: idle}),
        ...Object.fromEntries(engines.map(engine =>
            [`${path}/engines/${engine}/job_timeout_ms`, '5000'])),
    };
}

/**
 * Every PCI device the driver model knows about carries `power/runtime_status`;
 * the adapter reads it before anything xe publishes, so a fixture without it
 * would be describing a machine that does not exist.
 */
const powered = (device = DEVICE, state = 'active') =>
    ({[`${device}/power/runtime_status`]: state});

const machine = (files, {driverName = 'xe'} = {}) => fakeSysfs({
    files: {...powered(), ...files},
    links: {[`${DEVICE}/driver`]: `../../../bus/pci/drivers/${driverName}`},
});

test('no xe device means no components', async () => {
    assert.deepEqual(await driver.discover(fakeSysfs()), []);
    assert.deepEqual(
        await driver.discover(machine(gt(`${DEVICE}/tile0/gt0`), {driverName: 'i915'})), [],
        'a device bound to another driver is not ours');
});

test('each GT becomes its own component, named after the engines it has', async () => {
    const components = await driver.discover(machine({
        ...gt(`${DEVICE}/tile0/gt0`),
        ...gt(`${DEVICE}/tile0/gt1`, {engines: ['vcs', 'vecs']}),
        ...gt(`${DEVICE}/tile0/gt3`, {engines: []}),
    }));
    assert.deepEqual(components.map(c => [c.id, c.title]), [
        ['gpu:xe:0', 'GPU — Render'],
        ['gpu:xe:1', 'GPU — Media/Codec'],
        ['gpu:xe:2', 'GPU — gt3'],
    ]);
});

test('a GT that also decodes video, as on Alchemist, is the render one', async () => {
    const [component] = await driver.discover(
        machine(gt(`${DEVICE}/tile0/gt0`, {engines: ['rcs', 'vcs', 'vecs']})));
    assert.equal(component.title, 'GPU — Render');
});

test('a GT that publishes no clock is skipped', async () => {
    const files = gt(`${DEVICE}/tile0/gt0`);
    delete files[`${DEVICE}/tile0/gt0/freq0/rpn_freq`];
    assert.deepEqual(await driver.discover(machine(files)), []);
});

test('GTs across multiple tiles are all found, in natural order', async () => {
    const components = await driver.discover(machine({
        ...gt(`${DEVICE}/tile0/gt0`, {engines: []}),
        ...gt(`${DEVICE}/tile2/gt4`, {engines: []}),
        ...gt(`${DEVICE}/tile10/gt2`, {engines: []}),
    }));
    assert.deepEqual(components.map(c => c.title),
        ['GPU — gt0', 'GPU — gt4', 'GPU — gt2']);
});

test('a reading carries the frequency shape and the throttle registers', async () => {
    const [component] = await driver.discover(machine(gt(`${DEVICE}/tile0/gt0`, {
        act: 1200, max: 1600, rp0: 2100, status: 1, thermal: 1, prochot: 0,
    })));
    assert.deepEqual(await component.read(), {
        currentMhz: 1200, maxMhz: 1600, rp0Mhz: 2100, idle: false,
        throttled: 1, slowedBy: 'heat',
    });
});

// `act_freq` is what PCODE granted and `cur_freq` what was asked for. A GPU held
// back by its firmware is where they differ, so showing the request would report
// full speed on exactly the machine this extension exists for.
test('the clock reported is the one granted, and the requested one is not even read', async () => {
    const read = [];
    const clock = async act => {
        const files = {...powered(), ...gt(`${DEVICE}/tile0/gt0`, {act, cur: 2000})};
        const links = {[`${DEVICE}/driver`]: '../../../bus/pci/drivers/xe'};
        const sysfs = fakeSysfs({files, links, onRead: path => read.push(path)});
        return (await (await driver.discover(sysfs))[0].read()).currentMhz;
    };
    assert.equal(await clock(800), 800);
    assert.equal(await clock(0), 0, 'a parked GT runs at nothing');
    assert.equal(await clock('garbage'), null, 'the request does not stand in');
    // `xe_guc_pc_get_cur_freq()` blocks RC6, so it wakes a parked GT.
    assert.ok(!read.some(path => path.endsWith('/cur_freq')));
});

// `xe_gt_throttle.c` picks the attribute group per platform: `cri_throttle_attrs`
// (XE_CRESCENTISLAND) publishes no `reason_thermal` and no `reason_vr_thermalert`
// at all, offering `reason_soc_thermal`, `reason_soc_avg_thermal`,
// `reason_mem_thermal` and `reason_vr_thermal` instead. Reading the whole table
// is what lets one adapter answer on both without parsing the `reasons` string.
test('a platform without reason_thermal still reports the limit it does publish', async () => {
    const [component] = await driver.discover(machine(gt(`${DEVICE}/tile0/gt0`, {
        reasons: {
            status: 1, reason_pl1: 1, reason_prochot: 0,
            reason_soc_thermal: 1, reason_soc_avg_thermal: 0,
            reason_mem_thermal: 0, reason_vr_thermal: 0, reason_iccmax: 0,
        },
    })));
    assert.equal((await component.read()).slowedBy, 'SoC heat');
});

test('the running-average thermal limit is a thermal reason, and PL1 is not', async () => {
    const reasonFor = async reasons =>
        (await (await driver.discover(machine(gt(`${DEVICE}/tile0/gt0`, {reasons}))))[0].read()).slowedBy;

    assert.equal(await reasonFor({status: 1, reason_ratl: 1}), 'heat (running average limit)');
    assert.equal(await reasonFor({status: 1, reason_vr_thermalert: 1}),
        'voltage regulator heat');
    assert.equal(await reasonFor({status: 1, reason_pl1: 1, reason_pl2: 1, reason_vr_tdc: 1}), null,
        'power and current limits are not heat');
});

test('a parked engine is detected from its render/media C6 state', async () => {
    for (const idle of ['gt-c6', 'GT-C6'])
        assert.equal((await (await driver.discover(machine(gt(`${DEVICE}/tile0/gt0`, {idle, act: 300}))))[0]
            .read()).idle, true, `for ${idle}`);
});

test('an active C0 state is not idle', async () => {
    assert.equal((await (await driver.discover(machine(gt(`${DEVICE}/tile0/gt0`, {idle: 'gt-c0'}))))[0]
        .read()).idle, false);
});

test('an actual frequency of zero means parked even without an idle node', async () => {
    const files = gt(`${DEVICE}/tile0/gt0`, {act: 0});
    delete files[`${DEVICE}/tile0/gt0/gtidle/idle_status`];
    assert.equal((await (await driver.discover(machine(files)))[0].read()).idle, true);
});

test('an unreadable idle node with a running clock is not idle', async () => {
    const files = gt(`${DEVICE}/tile0/gt0`, {act: 900});
    delete files[`${DEVICE}/tile0/gt0/gtidle/idle_status`];
    assert.equal((await (await driver.discover(machine(files)))[0].read()).idle, false);
});

test('absent throttle registers read as null rather than as zero', async () => {
    const files = gt(`${DEVICE}/tile0/gt0`);
    for (const node of ['status', 'reason_thermal', 'reason_prochot'])
        delete files[`${DEVICE}/tile0/gt0/freq0/throttle/${node}`];
    const reading = await (await driver.discover(machine(files)))[0].read();
    assert.deepEqual([reading.throttled, reading.slowedBy], [null, null]);
});

// A parked GT's throttle registers cannot mean anything, so the adapter does not
// read them. Note what this does *not* buy: by this point the device is awake.
// Every frequency attribute xe publishes is behind `guard(xe_pm_runtime)`, which
// resumes unconditionally, so the wake happened at the first read of the poll.
// The test below is the one that keeps the GPU asleep.
test('a parked GT is asked for its ceiling and nothing else', async () => {
    const read = [];
    const sysfs = fakeSysfs({
        files: {...powered(), ...gt(`${DEVICE}/tile0/gt0`, {act: 0, status: 1, thermal: 1, prochot: 1})},
        links: {[`${DEVICE}/driver`]: '../../../bus/pci/drivers/xe'},
        onRead: path => read.push(path.split('/').at(-1)),
    });
    const [component] = await driver.discover(sysfs);
    read.length = 0;
    const reading = await component.read();
    assert.deepEqual([reading.idle, reading.throttled, reading.slowedBy], [true, null, null]);
    assert.deepEqual(read.sort(), ['act_freq', 'idle_status', 'rp0_freq', 'runtime_status']);
});

test('a parked GT has no clock, even where it still had one a moment earlier', async () => {
    const files = gt(`${DEVICE}/tile0/gt0`, {act: 500, idle: 'gt-c6'});
    const reading = await (await driver.discover(machine(files)))[0].read();
    assert.deepEqual([reading.idle, reading.currentMhz], [true, 0]);
});

// The power fix that actually works. `xe_pm.h` defines `guard(xe_pm_runtime)`
// over `xe_pm_runtime_get()`, which ends in an unconditional `pm_runtime_resume()`
// — so act_freq, max_freq and gtidle/idle_status each resume a
// suspended GPU, and with an autosuspend delay of 1000 ms a short poll interval
// would stop it ever suspending. `power/runtime_status` belongs to the driver
// model, not to xe: `runtime_status_show()` formats a field and returns.
test('a runtime-suspended device is read without touching one guarded attribute', async () => {
    const read = [];
    const files = {
        ...powered(DEVICE, 'suspended'),
        ...gt(`${DEVICE}/tile0/gt0`, {act: 1500, cur: 1500, status: 1, thermal: 1}),
    };
    const sysfs = fakeSysfs({
        files,
        links: {[`${DEVICE}/driver`]: '../../../bus/pci/drivers/xe'},
    });
    const component = (await driver.discover(sysfs))[0];

    const watched = fakeSysfs({
        files,
        links: {[`${DEVICE}/driver`]: '../../../bus/pci/drivers/xe'},
        onRead: path => read.push(path),
    });
    const reading = await (await driver.discover(watched))[0].read();

    assert.equal(component.title, 'GPU — Render');
    assert.deepEqual(
        {idle: reading.idle, currentMhz: reading.currentMhz, rp0Mhz: reading.rp0Mhz},
        {idle: true, currentMhz: 0, rp0Mhz: null});
    assert.deepEqual([reading.throttled, reading.slowedBy], [null, null]);

    // Discovery included: a discrete card is asleep most of the time. Of what xe
    // publishes only `rpn_freq` never resumed it, in any kernel.
    assert.deepEqual([...new Set(read)].sort(), [
        `${DEVICE}/power/runtime_status`, `${DEVICE}/tile0/gt0/freq0/rpn_freq`,
    ], 'anything else would have woken the GPU');
});

test('an absent runtime_status is not read as suspended', async () => {
    // A kernel built without runtime PM publishes no such file, and there is
    // then no suspend to avoid. Falling back to the xe attributes is right;
    // treating a missing file as "suspended" would report a busy GPU as idle.
    const files = gt(`${DEVICE}/tile0/gt0`, {cur: 1500});
    const reading = await (await driver.discover(fakeSysfs({
        files,
        links: {[`${DEVICE}/driver`]: '../../../bus/pci/drivers/xe'},
    })))[0].read();
    assert.equal(reading.idle, false);
    assert.equal(reading.currentMhz, 1500);
});

test('two xe devices produce distinct component ids', async () => {
    const second = '/sys/bus/pci/devices/0000:03:00.0';
    const components = await driver.discover(fakeSysfs({
        files: {...gt(`${DEVICE}/tile0/gt0`), ...gt(`${second}/tile0/gt0`)},
        links: {
            [`${DEVICE}/driver`]: '/bus/pci/drivers/xe',
            [`${second}/driver`]: '/bus/pci/drivers/xe',
        },
    }));
    assert.deepEqual(components.map(c => c.id), ['gpu:xe:0', 'gpu:xe:1']);
});

test('a GT whose lowest clock is unreadable or zero is not discovered', async () => {
    // Discovery must apply the same bar as the rule: otherwise the GT is kept,
    // reports "no data" forever, and suppresses the missing-GPU warning by
    // looking like a successful find.
    for (const rpn of ['0', 'unknown', '']) {
        const files = gt(`${DEVICE}/tile0/gt0`);
        files[`${DEVICE}/tile0/gt0/freq0/rpn_freq`] = rpn;
        assert.deepEqual(await driver.discover(machine(files)), [], `for RPn ${JSON.stringify(rpn)}`);
    }
});

// `THROTTLE_ATTR_RO(status, U32_MAX)` masks nothing, and
// `xe_gt_throttle_get_limit_reasons()` has already reduced the register to the
// platform's own mask — so a status of 0 is the same read saying every reason
// bit is 0. Each reason attribute is another MMIO read behind its own
// `guard(xe_pm_runtime)`, so on a nominal machine that is eight per GT per poll
// for a question already answered.
test('a GT reporting no limit does not have its reason registers read', async () => {
    const read = [];
    const files = gt(`${DEVICE}/tile0/gt0`, {reasons: {status: 0}});
    const sysfs = fakeSysfs({
        files: {...powered(), ...files},
        links: {[`${DEVICE}/driver`]: '../../../bus/pci/drivers/xe'},
        onRead: path => read.push(path),
    });
    const component = (await driver.discover(sysfs))[0];
    read.length = 0;
    const reading = await component.read();

    assert.deepEqual([reading.throttled, reading.slowedBy], [0, null], 'null, because they were never read');
    assert.ok(read.some(path => path.endsWith('/throttle/status')), 'status is read');
    assert.deepEqual(read.filter(path => path.includes('/throttle/reason_')), [],
        'and nothing else in that register is');
});

test('a GT that is limited has every reason read, so the cause can be named', async () => {
    const read = [];
    const sysfs = fakeSysfs({
        files: {...powered(), ...gt(`${DEVICE}/tile0/gt0`, {reasons: {status: 1}})},
        links: {[`${DEVICE}/driver`]: '../../../bus/pci/drivers/xe'},
        onRead: path => read.push(path),
    });
    await (await driver.discover(sysfs))[0].read();
    for (const name of ['thermal', 'ratl', 'vr_thermalert', 'soc_thermal', 'prochot'])
        assert.ok(read.some(path => path.endsWith(`/throttle/reason_${name}`)), name);
});
