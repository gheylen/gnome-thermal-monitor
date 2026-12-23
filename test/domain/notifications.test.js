// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {Confidence} from '../../src/domain/confidence.js';
import {NotificationGate} from '../../src/domain/notifications.js';

const MINUTE = 60_000;
const INTERVAL = 10 * MINUTE;

const poll = (level, component, throttleStarted = false) =>
    ({level, throttleStarted, components: [{level: Confidence.LOW}, {level: component}]});
const began = poll(Confidence.CONFIRMED, Confidence.CONFIRMED, true);
const throttling = poll(Confidence.CONFIRMED, Confidence.CONFIRMED);
const lingering = poll(Confidence.CONFIRMED, Confidence.LOW);
const calm = poll(Confidence.LOW, Confidence.LOW);

test('the beginning is announced, once', () => {
    const gate = new NotificationGate();
    assert.equal(gate.admits(calm, 0, INTERVAL), false);
    assert.equal(gate.admits(began, 1000, INTERVAL), true, 'the first is never held back');
    assert.equal(gate.admits(throttling, 2000, INTERVAL), false);
    assert.equal(gate.admits(throttling, 1000 + 9 * INTERVAL, INTERVAL), false,
        'one long stretch is one notification');
});

test('throttling that begins again after the interval is announced at once', () => {
    const gate = new NotificationGate();
    gate.admits(began, 0, INTERVAL);
    gate.admits(calm, MINUTE, INTERVAL);
    assert.equal(gate.admits(began, INTERVAL, INTERVAL), true);
});

// A short burst used to swallow the hours of throttling that followed it.
test('throttling that begins too soon is announced when the interval ends', () => {
    const gate = new NotificationGate();
    gate.admits(began, 0, INTERVAL);
    gate.admits(calm, MINUTE, INTERVAL);
    assert.equal(gate.admits(began, 2 * MINUTE, INTERVAL), false);
    assert.equal(gate.admits(throttling, INTERVAL - 1, INTERVAL), false);
    assert.equal(gate.admits(lingering, INTERVAL, INTERVAL), false, 'nothing throttles right now');
    assert.equal(gate.admits(throttling, INTERVAL + 1, INTERVAL), true);
    assert.equal(gate.admits(throttling, 9 * INTERVAL, INTERVAL), false);
});

test('and is forgotten if it is over by then', () => {
    const gate = new NotificationGate();
    gate.admits(began, 0, INTERVAL);
    gate.admits(calm, MINUTE, INTERVAL);
    gate.admits(began, 2 * MINUTE, INTERVAL);
    gate.admits(calm, 3 * MINUTE, INTERVAL);
    assert.equal(gate.admits(throttling, INTERVAL, INTERVAL), false);
});

test('switched on halfway, the stretch under way is still announced', () => {
    const gate = new NotificationGate();
    assert.equal(gate.admits(began, 0, null), false);
    assert.equal(gate.admits(throttling, 1000, INTERVAL), true);
    assert.equal(gate.admits(throttling, 2000, INTERVAL), false);
});

test('a clock that was set back does not silence notifications', () => {
    const gate = new NotificationGate();
    gate.admits(began, INTERVAL, INTERVAL);
    gate.admits(calm, INTERVAL + 1, INTERVAL);
    assert.equal(gate.admits(began, 10, INTERVAL), true);
});
