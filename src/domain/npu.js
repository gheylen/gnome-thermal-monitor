// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Intel NPU rules. The NPU publishes a frequency, a maximum and a busy-time
// counter, but no throttle signal. Running below maximum is as consistent with a
// light load, so no active verdict rises above LOW.

import {Confidence} from './confidence.js';
import {NEAR_THROTTLE_C} from './temperature.js';

/**
 * @typedef {object} NpuReading
 * @property {number|null} currentMhz
 * @property {number|null} maxMhz
 *   The ceiling in force — the configured one where the part publishes it, the
 *   hardware one otherwise. Every ratio here measures against this.
 * @property {number|null} hardwareMaxMhz
 *   The PLL's own ceiling. Equal to `maxMhz` unless software lowered it.
 * @property {number|null} busyUs  Monotonic busy-time accumulator.
 */

/** At or above this share of the ceiling in force, the NPU is at full tilt. */
const NOMINAL_RATIO = 0.85;

/**
 * The frequency pair and, where software lowered the ceiling, the hardware's own.
 *
 * @param {NpuReading} reading
 * @returns {string}
 */
function frequencyText({currentMhz, maxMhz, hardwareMaxMhz}) {
    const text = `${currentMhz} / ${maxMhz} MHz`;
    return hardwareMaxMhz > maxMhz ? `${text} of ${hardwareMaxMhz} available` : text;
}

const unknown = () => ({level: Confidence.UNKNOWN, summary: 'No data', detail: ''});

/**
 * @param {NpuReading} reading
 * @param {NpuReading|null|undefined} previous
 * @param {import('./monitor.js').Context} context
 * @returns {string}
 */
function describeActivity(reading, previous, {packageTempC, packageThrottlePointC}) {
    const {currentMhz, maxMhz, busyUs} = reading;
    const frequency = frequencyText(reading);
    const previousBusyUs = previous?.busyUs ?? null;

    // Without an earlier busy time there is no interval to describe.
    if (previousBusyUs === null)
        return frequency;

    // A negative delta means the accumulator reset (suspend/resume): not new work.
    if (Math.max(0, busyUs - previousBusyUs) === 0)
        return `${frequency} — no new work this interval`;

    const share = currentMhz / maxMhz;
    if (share >= NOMINAL_RATIO)
        return `${frequency} — nominal`;

    const percent = Math.round(share * 100);
    return `${frequency} (${percent}%)${thermalContext(packageTempC, packageThrottlePointC)}`;
}

/**
 * A CPU near its trip point is the likeliest reason for a slow NPU, since they
 * share a die. Worded as a fact about the CPU, and only where it publishes a trip
 * point.
 *
 * @param {number|null} packageTempC
 * @param {number|null} packageThrottlePointC
 * @returns {string}
 */
function thermalContext(packageTempC, packageThrottlePointC) {
    if (packageTempC === null || !(packageThrottlePointC > 0)) return '';
    const headroom = packageThrottlePointC - packageTempC;
    if (headroom > NEAR_THROTTLE_C) return '';
    return headroom <= 0
        ? ' — CPU at its throttle point'
        : ` — CPU ${headroom}°C from its throttle point`;
}

/**
 * @param {NpuReading|null} reading
 * @param {NpuReading|null|undefined} previous
 * @param {import('./monitor.js').Context} context
 * @returns {import('./monitor.js').Verdict}
 */
export function assessNpu(reading, previous, context) {
    if (!reading || reading.currentMhz === null || !(reading.maxMhz > 0))
        return unknown();

    if (reading.currentMhz === 0)
        return {
            level: Confidence.IDLE,
            summary: 'Idle',
            detail: frequencyText(reading),
        };

    // Running, but we cannot tell whether it is doing anything.
    if (reading.busyUs === null)
        return unknown();

    return {
        level: Confidence.LOW,
        summary: 'Active',
        detail: describeActivity(reading, previous, context),
    };
}
