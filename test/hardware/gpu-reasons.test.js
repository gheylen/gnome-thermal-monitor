// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Which of a GPU's throttle-reason flags count.
//
// This is the hardware knowledge the domain rule deliberately does not have, so
// it is the piece that has to be right about Intel's registers: a power limit
// listed here would be presented to the user as throttling, which is the one
// mistake this project exists to avoid.

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {THROTTLE_REASONS, firstThrottleReason} from '../../src/hardware/gpu-reasons.js';

/** A reader over a plain `attribute → value` map, as an adapter supplies. */
const reading = flags => attribute =>
    Object.hasOwn(flags, attribute) ? flags[attribute] : null;

test('nothing asserted is no reason at all', async () => {
    assert.equal(await firstThrottleReason(reading({})), null, 'nothing published');
    assert.equal(await firstThrottleReason(reading({thermal: 0, ratl: 0})), null, 'published and clear');
});

test('an asserted flag is named', async () => {
    assert.equal(await firstThrottleReason(reading({thermal: 1})), 'heat');
    assert.equal(await firstThrottleReason(reading({ratl: 1})), 'heat (running average limit)');
    assert.equal(await firstThrottleReason(reading({vr_thermalert: 1})),
        'voltage regulator heat');
});

// xe_gt_throttle.c gives Crescent Island `reason_prochot` but no `reason_thermal`
// or `reason_ratl` at all, replacing them with three of its own. Reading every
// name and taking the first that is set is what covers both platforms without
// parsing the `reasons` display string, which carries no stability guarantee.
test('the Crescent Island set is covered, and costs nothing elsewhere', async () => {
    assert.equal(await firstThrottleReason(reading({soc_thermal: 1})), 'SoC heat');
    assert.equal(await firstThrottleReason(reading({mem_thermal: 1})), 'memory heat');
    assert.equal(await firstThrottleReason(reading({vr_thermal: 1})), 'voltage regulator heat');

    // On a consumer part those three do not exist, and an absent attribute is
    // null rather than 0 — which must not read as asserted.
    assert.equal(await firstThrottleReason(reading({thermal: 0})), null);
});

test('an external signal is named, but only where nothing else is', async () => {
    assert.equal(await firstThrottleReason(reading({thermal: 1, ratl: 1, soc_thermal: 1})), 'heat');
    assert.equal(await firstThrottleReason(reading({thermal: 1, prochot: 1})), 'heat');
    assert.equal(await firstThrottleReason(reading({prochot: 1})), 'an external signal (PROCHOT)');
});

test('only 1 counts as asserted', async () => {
    // A reason attribute is a boolean the driver renders as 0 or 1. Anything
    // else is a value this adapter does not understand, and guessing at it is
    // how a power limit comes to be reported as throttling.
    for (const value of [null, 0, -1, 2, '1'])
        assert.equal(await firstThrottleReason(reading({thermal: value})), null, String(value));
});

test('no power or current limit is listed', () => {
    // The whole point. pl1 in particular is asserted under essentially any real
    // GPU workload, so listing it would paint the panel red during video
    // playback.
    const attributes = THROTTLE_REASONS.map(reason => reason.attribute);
    for (const power of ['pl1', 'pl2', 'pl4', 'vr_tdc', 'iccmax', 'psys_pl1', 'psys_pl2'])
        assert.ok(!attributes.includes(power), `${power} is normal use`);
    assert.ok(!attributes.includes('status'), 'status is any limit at all');
});

test('the table is ordered, frozen, and free of duplicates', () => {
    assert.ok(Object.isFrozen(THROTTLE_REASONS));
    const attributes = THROTTLE_REASONS.map(reason => reason.attribute);
    assert.deepEqual(attributes, [...new Set(attributes)]);
    assert.equal(attributes[0], 'thermal', 'the common case is checked first');
    for (const {attribute, label} of THROTTLE_REASONS) {
        assert.match(attribute, /^[a-z][a-z_]*$/, attribute);
        assert.ok(label.length > 0, attribute);
    }
});
