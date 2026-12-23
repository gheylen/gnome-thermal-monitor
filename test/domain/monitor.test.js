// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The Monitor aggregate — every decision behind what the panel shows.

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate as everythingAnswered} from 'node:timers/promises';

import {Confidence} from '../../src/domain/confidence.js';
import {Monitor} from '../../src/domain/monitor.js';
import {Thresholds} from '../../src/domain/thresholds.js';
import {poll} from '../helpers/poll.js';

const THRESHOLDS = new Thresholds(88, 94);

/** A component whose readings and verdicts are scripted by the test. */
function stub(id, {readings = [], verdict, title = id, temperatureC, throttlePointC} = {}) {
    const seen = [];
    let polls = 0;
    return {
        component: {
            id,
            title,
            read: async () => readings[Math.min(polls++, readings.length - 1)] ?? null,
            assess: (reading, previous, context) => {
                seen.push({reading, previous, context});
                return typeof verdict === 'function'
                    ? verdict(reading, previous, context)
                    : {level: Confidence.LOW, summary: 'ok', detail: '', ...verdict};
            },
            ...(temperatureC ? {temperatureC} : {}),
            ...(throttlePointC ? {throttlePointC} : {}),
        },
        seen,
    };
}

const level = value => ({level: value, summary: value, detail: ''});

/** A controllable clock, so linger is tested by arithmetic rather than by waiting. */
function clock(start = 1000) {
    let value = start;
    return {now: () => value, advance: ms => { value += ms; }};
}

/** A Monitor whose clock stands still. The tests about the linger pass their own. */
const monitorOf = (components, options = {}) =>
    new Monitor(components, {now: () => 0, onError: () => {}, ...options});

test('the thresholds a rule sees are ordered, however the settings arrived', async () => {
    const cpu = stub('cpu', {readings: [{}]});
    await poll(monitorOf([cpu.component]), new Thresholds(94, 88));
    assert.equal(cpu.seen[0].context.thresholds.warnC, 88);
    assert.equal(cpu.seen[0].context.thresholds.critC, 94);
});

test('a monitor with no components reports UNKNOWN rather than "all clear"', async () => {
    const snapshot = await poll(monitorOf([]), THRESHOLDS);
    assert.equal(snapshot.level, Confidence.UNKNOWN);
    assert.equal(snapshot.temperatureC, null);
    assert.deepEqual(snapshot.components, []);
    assert.equal(snapshot.throttlingCount, null);
});

test('the panel level is the worst across components', async () => {
    const monitor = monitorOf([
        stub('a', {verdict: level(Confidence.IDLE)}).component,
        stub('b', {verdict: level(Confidence.MEDIUM)}).component,
        stub('c', {verdict: level(Confidence.LOW)}).component,
    ]);
    assert.equal((await poll(monitor, THRESHOLDS)).level, Confidence.MEDIUM);
});

test('each component keeps its own identity, title and verdict in the snapshot', async () => {
    const monitor = monitorOf([
        stub('cpu:intel', {title: 'CPU', verdict: {level: Confidence.HIGH, summary: '92°C', detail: 'hot'}}).component,
    ]);
    assert.deepEqual((await poll(monitor, THRESHOLDS)).components, [
        {id: 'cpu:intel', title: 'CPU', level: Confidence.HIGH, summary: '92°C', detail: 'hot'},
    ]);
});

test('normalised thresholds and the shared package temperature reach every rule', async () => {
    const cpu = stub('cpu', {readings: [{t: 91}], temperatureC: reading => reading.t});
    const gpu = stub('gpu');
    await poll(monitorOf([cpu.component, gpu.component]), new Thresholds(94, 88));
    assert.deepEqual(gpu.seen[0].context, {
        packageTempC: 91,
        packageThrottlePointC: null,
        thresholds: new Thresholds(88, 94),
    });
});

test('the trip point comes from the same component as the temperature', async () => {
    // A temperature from one sensor and a TjMax from another would produce a
    // headroom describing no hardware at all, so the projection is only
    // consulted on the component that supplied the temperature.
    const cool = stub('cool', {
        readings: [{t: null, crit: 85}],
        temperatureC: reading => reading.t,
        throttlePointC: reading => reading.crit,
    });
    const hot = stub('hot', {
        readings: [{t: 91, crit: 100}],
        temperatureC: reading => reading.t,
        throttlePointC: reading => reading.crit,
    });
    const gpu = stub('gpu');
    await poll(monitorOf([cool.component, hot.component, gpu.component]), THRESHOLDS);
    const {packageTempC, packageThrottlePointC} = gpu.seen[0].context;
    assert.deepEqual([packageTempC, packageThrottlePointC], [91, 100],
        'the first component with a temperature supplies both, or neither');
});

test('a component offering a temperature but no trip point still shares the temperature', async () => {
    const cpu = stub('cpu', {readings: [{t: 70}], temperatureC: reading => reading.t});
    const gpu = stub('gpu');
    await poll(monitorOf([cpu.component, gpu.component]), THRESHOLDS);
    assert.equal(gpu.seen[0].context.packageTempC, 70);
    assert.equal(gpu.seen[0].context.packageThrottlePointC, null);
});

test('the package temperature is collected before any rule runs, whatever the order', async () => {
    // The GPU rule needs the CPU temperature even though the GPU is assessed first.
    const gpu = stub('gpu');
    const cpu = stub('cpu', {readings: [{t: 77}], temperatureC: reading => reading.t});
    await poll(monitorOf([gpu.component, cpu.component]), THRESHOLDS);
    assert.equal(gpu.seen[0].context.packageTempC, 77);
});

test('the first component offering a temperature wins', async () => {
    const first = stub('a', {readings: [{t: null}], temperatureC: reading => reading.t});
    const second = stub('b', {readings: [{t: 60}], temperatureC: reading => reading.t});
    const third = stub('c', {readings: [{t: 99}], temperatureC: reading => reading.t});
    const snapshot = await poll(monitorOf([first.component, second.component, third.component]), THRESHOLDS);
    assert.equal(snapshot.temperatureC, 60, 'a null offer is skipped, later offers are not');
});

test('the previous reading is the one from the poll before, not from this poll', async () => {
    const cpu = stub('cpu', {readings: [{n: 1}, {n: 2}, {n: 3}]});
    const monitor = monitorOf([cpu.component]);
    await poll(monitor, THRESHOLDS);
    await poll(monitor, THRESHOLDS);
    await poll(monitor, THRESHOLDS);
    assert.deepEqual(cpu.seen.map(call => [call.previous, call.reading]),
        [[undefined, {n: 1}], [{n: 1}, {n: 2}], [{n: 2}, {n: 3}]]);
});

test('a missed reading does not hide what happened before the next one', async () => {
    const cpu = stub('cpu', {readings: [{n: 1}, null, {n: 3}]});
    const monitor = monitorOf([cpu.component]);
    for (let i = 0; i < 3; i++) await poll(monitor, THRESHOLDS);
    assert.deepEqual(cpu.seen.map(({previous}) => previous?.n), [undefined, 1, 1]);
});

test('every rule sees the same previous-poll window, even mid-pass', async () => {
    // Advancing the window per component would let a later rule see this poll's
    // reading as "previous". Both must still see poll 1's reading on poll 2.
    const a = stub('a', {readings: [{n: 1}, {n: 2}]});
    const b = stub('b', {readings: [{n: 10}, {n: 20}]});
    const monitor = monitorOf([a.component, b.component]);
    await poll(monitor, THRESHOLDS);
    await poll(monitor, THRESHOLDS);
    assert.deepEqual(a.seen[1].previous, {n: 1});
    assert.deepEqual(b.seen[1].previous, {n: 10});
});

test('a panel suffix is picked up from whichever component offers one', async () => {
    const monitor = monitorOf([
        stub('a').component,
        stub('b', {verdict: {...level(Confidence.CONFIRMED), throttlingCount: 3}}).component,
    ]);
    assert.equal((await poll(monitor, THRESHOLDS)).throttlingCount, 3);
});

// "3" beside the temperature reads as "three cores are throttling", which is a
// claim only a hardware counter earns. A rule that attached a count to a lesser
// verdict would put that claim on the panel without the evidence behind it, so
// the Snapshot takes one only from a component that is CONFIRMED.
test('a count on a verdict short of CONFIRMED never reaches the panel', async () => {
    for (const notConfirmed of [Confidence.HIGH, Confidence.MEDIUM, Confidence.LOW]) {
        const monitor = monitorOf([
            stub('a', {verdict: {...level(notConfirmed), throttlingCount: 7}}).component,
        ]);
        assert.equal((await poll(monitor, THRESHOLDS)).throttlingCount, null, notConfirmed);
    }
});

test('the confirmed component supplies the count, not whichever comes first', async () => {
    const monitor = monitorOf([
        stub('a', {verdict: {...level(Confidence.MEDIUM), throttlingCount: 7}}).component,
        stub('b', {verdict: {...level(Confidence.CONFIRMED), throttlingCount: 2}}).component,
    ]);
    assert.equal((await poll(monitor, THRESHOLDS)).throttlingCount, 2);
});

// The linger holds the panel red after the burst ends. Nothing is throttling by
// then, so there is no honest number to put beside the temperature.
test('the count goes with the throttle, not with the linger', async () => {
    const time = clock();
    let throttling = true;
    const monitor = monitorOf([
        stub('a', {verdict: () => throttling
            ? {...level(Confidence.CONFIRMED), throttlingCount: 4}
            : level(Confidence.LOW)}).component,
    ], {now: time.now, lingerMs: 30_000});

    assert.equal((await poll(monitor, THRESHOLDS)).throttlingCount, 4);

    throttling = false;
    time.advance(1000);
    const lingering = await poll(monitor, THRESHOLDS);
    assert.equal(lingering.level, Confidence.CONFIRMED, 'still red');
    assert.equal(lingering.throttlingCount, null, 'but nothing is throttling now');
});

// ── Linger ────────────────────────────────────────────────────────────────

test('a confirmed throttle holds the panel red for the linger window', async () => {
    const time = clock();
    let throttling = true;
    const monitor = monitorOf(
        [stub('cpu', {verdict: () => level(throttling ? Confidence.CONFIRMED : Confidence.LOW)}).component],
        {now: time.now, lingerMs: 30_000});

    const first = await poll(monitor, THRESHOLDS);
    assert.equal(first.level, Confidence.CONFIRMED);
    assert.equal(first.lingerUntilMs, 31_000);

    throttling = false;
    time.advance(29_999);
    assert.equal((await poll(monitor, THRESHOLDS)).level, Confidence.CONFIRMED, 'still lingering');

    time.advance(1);
    const expired = await poll(monitor, THRESHOLDS);
    assert.equal(expired.level, Confidence.LOW);
    assert.equal(expired.lingerUntilMs, null);
});

test('a fresh throttle event extends the linger window', async () => {
    const time = clock();
    const monitor = monitorOf(
        [stub('cpu', {verdict: level(Confidence.CONFIRMED)}).component],
        {now: time.now, lingerMs: 100});
    await poll(monitor, THRESHOLDS);
    time.advance(50);
    assert.equal((await poll(monitor, THRESHOLDS)).lingerUntilMs, 1050 + 100);
});

test('the linger window is configurable and honoured to the millisecond', async () => {
    const time = clock();
    let throttling = true;
    const monitor = monitorOf(
        [stub('cpu', {verdict: () => level(throttling ? Confidence.CONFIRMED : Confidence.LOW)}).component],
        {now: time.now, lingerMs: 250});

    assert.equal((await poll(monitor, THRESHOLDS)).lingerUntilMs, 1250, 'the configured window, not the default');

    throttling = false;
    time.advance(249);
    assert.equal((await poll(monitor, THRESHOLDS)).level, Confidence.CONFIRMED, 'one millisecond short');
    time.advance(1);
    assert.equal((await poll(monitor, THRESHOLDS)).level, Confidence.LOW, 'exactly at the deadline');
});

test('a calm poll never opens a linger window', async () => {
    const monitor = monitorOf(
        [stub('cpu', {verdict: () => level(Confidence.LOW)}).component],
        {now: clock().now, lingerMs: 250});
    assert.equal((await poll(monitor, THRESHOLDS)).lingerUntilMs, null);
});

// ── Notification edge ─────────────────────────────────────────────────────

test('the throttle notification fires on the edge in, once per burst', async () => {
    const time = clock();
    let throttling = false;
    const monitor = monitorOf(
        [stub('cpu', {verdict: () => level(throttling ? Confidence.CONFIRMED : Confidence.LOW)}).component],
        {now: time.now, lingerMs: 10});

    assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, false);

    throttling = true;
    assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, true, 'the edge in');
    assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, false, 'still throttling, not a new burst');

    throttling = false;
    time.advance(20);
    assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, false, 'the edge out');

    throttling = true;
    assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, true, 'a genuinely new burst');
});

test('the linger keeps a flickering throttle from re-notifying', async () => {
    const time = clock();
    let throttling = true;
    const monitor = monitorOf(
        [stub('cpu', {verdict: () => level(throttling ? Confidence.CONFIRMED : Confidence.LOW)}).component],
        {now: time.now, lingerMs: 1000});

    assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, true);
    for (let i = 0; i < 5; i++) {
        throttling = !throttling;
        time.advance(10);
        assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, false);
    }
});

// ── Fault isolation ───────────────────────────────────────────────────────

test('a component that fails to read costs only itself', async () => {
    const errors = [];
    const failing = (id, read) => ({
        id, title: id, read,
        assess: reading => reading === null
            ? level(Confidence.UNKNOWN)
            : level(Confidence.CONFIRMED),
    });
    const monitor = monitorOf([
        failing('throws', () => { throw new Error('sysfs went away'); }),
        failing('rejects', async () => { throw new Error('sysfs went away'); }),
        stub('good', {verdict: level(Confidence.MEDIUM)}).component,
    ], {onError: id => errors.push(id)});

    const snapshot = await poll(monitor, THRESHOLDS);
    assert.equal(snapshot.level, Confidence.MEDIUM);
    assert.deepEqual(snapshot.components.map(component => component.level),
        [Confidence.UNKNOWN, Confidence.UNKNOWN, Confidence.MEDIUM]);
    assert.deepEqual(errors, ['throws', 'rejects']);
});

test('a component that never answers costs only itself, and is not asked again', {timeout: 2000}, async () => {
    let asked = 0;
    let answer;
    const hanging = {
        id: 'hanging', title: 'Hanging',
        read: () => { asked++; return new Promise(resolve => { answer = resolve; }); },
        assess: reading => level(reading === null ? Confidence.UNKNOWN : Confidence.LOW),
    };
    const good = stub('good', {readings: [{n: 1}, {n: 2}, {n: 3}]});
    const monitor = monitorOf([hanging, good.component]);
    const levels = async () => {
        const reading = monitor.read();
        await everythingAnswered();
        monitor.stopWaiting();
        return monitor.update(await reading, THRESHOLDS).components.map(c => c.level);
    };

    assert.deepEqual(await levels(), [Confidence.UNKNOWN, Confidence.LOW]);
    assert.deepEqual(await levels(), [Confidence.UNKNOWN, Confidence.LOW]);
    assert.equal(asked, 1, 'each further read would tie up one more thread');
    assert.deepEqual(good.seen.map(({reading}) => reading.n), [1, 2], 'the others carry on');

    answer({});
    assert.deepEqual(await levels(), [Confidence.LOW, Confidence.LOW], 'and it recovers');
    const next = monitor.read();
    await everythingAnswered();
    assert.equal(asked, 2);
    answer({});
    await next;
});

test('a component that throws while assessing degrades to UNKNOWN', async () => {
    const errors = [];
    const exploding = {
        id: 'bad', title: 'Bad',
        read: () => ({}),
        assess() { throw new Error('bad rule'); },
    };
    const snapshot = await poll(monitorOf([exploding], {onError: (id, error) => errors.push([id, error])}), THRESHOLDS);
    assert.equal(snapshot.components[0].level, Confidence.UNKNOWN);
    assert.match(snapshot.components[0].detail, /failed/i);
    assert.equal(errors.length, 1);
});

test('the component list is exposed for menu construction and cannot be swapped underneath', () => {
    const components = [stub('a').component];
    const monitor = monitorOf(components);
    components.push(stub('b').component);
    assert.deepEqual(monitor.components.map(component => component.id), ['a']);
});

test('the exposed component list is frozen', () => {
    const monitor = monitorOf([stub('a').component]);
    assert.ok(Object.isFrozen(monitor.components));
});

// ── Reassessment ──────────────────────────────────────────────────────────

// Thresholds come from GSettings, and a settings write arrives on every step of
// a spin button. Re-polling for each one would read all of sysfs inside the
// compositor and chop the PROCHOT delta window into slivers a burst can hide
// between — so a threshold change re-answers the last poll instead.

test('reassessment before the first poll has nothing to answer with', () => {
    assert.equal(monitorOf([stub('a').component]).reassess(THRESHOLDS), null);
});

test('reassessment does not touch the hardware', async () => {
    let reads = 0;
    const monitor = monitorOf([{
        id: 'cpu', title: 'CPU',
        read: () => { reads++; return {}; },
        assess: () => level(Confidence.LOW),
    }]);
    await poll(monitor, THRESHOLDS);
    assert.equal(reads, 1);
    monitor.reassess(THRESHOLDS);
    monitor.reassess(THRESHOLDS);
    assert.equal(reads, 1, 'no further reads');
});

test('reassessment answers the new thresholds against the last reading', async () => {
    const cpu = stub('cpu', {
        readings: [{tempC: 90}],
        temperatureC: reading => reading.tempC,
        verdict: (reading, previous, context) =>
            level(context.thresholds.isCritical(reading.tempC) ? Confidence.HIGH : Confidence.MEDIUM),
    });
    const monitor = monitorOf([cpu.component]);

    assert.equal((await poll(monitor, new Thresholds(88, 94))).level, Confidence.MEDIUM);
    assert.equal(monitor.reassess(new Thresholds(80, 85)).level, Confidence.HIGH);
    assert.equal(monitor.reassess(new Thresholds(88, 94)).level, Confidence.MEDIUM);
});

test('reassessment shows the rules the same previous reading the poll did', async () => {
    const cpu = stub('cpu', {readings: [{n: 1}, {n: 2}]});
    const monitor = monitorOf([cpu.component]);
    await poll(monitor, THRESHOLDS);
    await poll(monitor, THRESHOLDS);
    monitor.reassess(THRESHOLDS);

    const [, second, reassessed] = cpu.seen;
    assert.deepEqual(reassessed.reading, second.reading);
    assert.deepEqual(reassessed.previous, second.previous,
        'not the reading from the poll being reassessed');
});

test('reassessment does not advance the delta window', async () => {
    const cpu = stub('cpu', {readings: [{n: 1}, {n: 2}]});
    const monitor = monitorOf([cpu.component]);
    await poll(monitor, THRESHOLDS);
    monitor.reassess(THRESHOLDS);
    monitor.reassess(THRESHOLDS);
    await poll(monitor, THRESHOLDS);

    assert.deepEqual(cpu.seen.at(-1).previous, {n: 1},
        'the next real poll still diffs against the last real poll');
});

test('reassessment never claims a throttle burst has started', async () => {
    const time = clock();
    let throttling = false;
    const monitor = monitorOf(
        [stub('cpu', {verdict: () => level(throttling ? Confidence.CONFIRMED : Confidence.LOW)}).component],
        {now: time.now, lingerMs: 1000});

    await poll(monitor, THRESHOLDS);
    throttling = true;
    assert.equal((await poll(monitor, THRESHOLDS)).throttleStarted, true);

    // A settings write must not be able to re-fire a desktop notification.
    assert.equal(monitor.reassess(THRESHOLDS).throttleStarted, false);
    assert.equal(monitor.reassess(THRESHOLDS).throttleStarted, false);
});

test('reassessment does not extend the linger', async () => {
    const time = clock();
    const monitor = monitorOf(
        [stub('cpu', {verdict: level(Confidence.CONFIRMED)}).component],
        {now: time.now, lingerMs: 1000});

    assert.equal((await poll(monitor, THRESHOLDS)).lingerUntilMs, 2000);

    time.advance(500);
    const reassessed = monitor.reassess(THRESHOLDS);
    assert.equal(reassessed.lingerUntilMs, 2000, 'the deadline is the poll’s, not now');
    assert.equal(reassessed.level, Confidence.CONFIRMED, 'and the window is still open');
});

// Not extending it and not noticing it has closed are different things. A
// settings write after the window ran out must not answer CONFIRMED where a poll
// at the same instant would say LOW.
test('reassessment does not report a linger that has run out', async () => {
    const time = clock();
    let throttling = true;
    const monitor = monitorOf(
        [stub('cpu', {verdict: () => level(throttling ? Confidence.CONFIRMED : Confidence.LOW)})
            .component],
        {now: time.now, lingerMs: 1000});

    await poll(monitor, THRESHOLDS);
    throttling = false;

    time.advance(5000);
    const reassessed = monitor.reassess(THRESHOLDS);
    assert.equal(reassessed.lingerUntilMs, null);
    assert.equal(reassessed.level, Confidence.LOW);
    assert.equal((await poll(monitor, THRESHOLDS)).level, Confidence.LOW,
        'and the poll that follows agrees with it');
});

test('reassessment orders inverted thresholds just as a poll does', async () => {
    const cpu = stub('cpu', {
        readings: [{}],
        verdict: (_reading, _previous, context) =>
            ({...level(Confidence.LOW), detail:
                `${context.thresholds.warnC}/${context.thresholds.critC}`}),
    });
    const monitor = monitorOf([cpu.component]);
    await poll(monitor, THRESHOLDS);
    assert.equal(monitor.reassess(new Thresholds(94, 88)).components[0].detail, '88/94');
});

test('reassessment does not re-report a component that already failed', async () => {
    // A settings write arrives on every step of a spin button. Repeating the
    // error would put one line in the journal per step, from inside the
    // compositor, for a failure already reported once.
    const errors = [];
    const monitor = monitorOf([{
        id: 'bad', title: 'Bad',
        read: () => ({}),
        assess() { throw new Error('broken rule'); },
    }], {onError: id => errors.push(id)});

    await poll(monitor, THRESHOLDS);
    assert.equal(errors.length, 1, 'the poll reports it once');

    monitor.reassess(THRESHOLDS);
    monitor.reassess(THRESHOLDS);
    monitor.reassess(THRESHOLDS);
    assert.equal(errors.length, 1, 'reassessments stay quiet');

    await poll(monitor, THRESHOLDS);
    assert.equal(errors.length, 2, 'the next real poll reports it again');
});

test('a reassessment still degrades a broken component to UNKNOWN', async () => {
    // Quiet is not the same as pretending it worked.
    const monitor = monitorOf([{
        id: 'bad', title: 'Bad',
        read: () => ({}),
        assess() { throw new Error('broken rule'); },
    }]);
    await poll(monitor, THRESHOLDS);
    const snapshot = monitor.reassess(THRESHOLDS);
    assert.equal(snapshot.components[0].level, Confidence.UNKNOWN);
    assert.match(snapshot.components[0].detail, /failed/i);
});

test('the linger can change while running, and zero turns it off', async () => {
    const time = clock();
    let level = Confidence.CONFIRMED;
    const monitor = new Monitor([{
        id: 'cpu', title: 'CPU', read: () => ({}),
        assess: () => ({level, summary: '', detail: ''}),
    }], {now: time.now});
    monitor.lingerMs = 0;
    assert.equal((await poll(monitor, THRESHOLDS)).lingerUntilMs, null);
    level = Confidence.LOW;
    assert.equal((await poll(monitor, THRESHOLDS)).level, Confidence.LOW);
});

test('shortening the linger releases a panel that is already held', async () => {
    const time = clock();
    let level = Confidence.CONFIRMED;
    const monitor = new Monitor([{
        id: 'cpu', title: 'CPU', read: () => ({}),
        assess: () => ({level, summary: '', detail: ''}),
    }], {now: time.now, lingerMs: 600_000});
    await poll(monitor, THRESHOLDS);
    level = Confidence.LOW;
    assert.equal((await poll(monitor, THRESHOLDS)).level, Confidence.CONFIRMED);
    monitor.lingerMs = 0;
    assert.equal(monitor.reassess(THRESHOLDS).level, Confidence.LOW);
});
