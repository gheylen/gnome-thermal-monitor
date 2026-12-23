// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Intel GPU rules, shared by the xe and i915 adapters. Two tiers of
// evidence:
//
// Throttle reason flags: the driver's own report that the GPU was slowed down, and
// by what. Which ones count is in src/hardware/gpu-reasons.js. The legacy i915 layout
// has none.
//
// Frequency shape, never above LOW. `max_freq` is a request that software lowers,
// TLP and gamemode among them, which is not the hardware throttling.
//
// Never MEDIUM: these adapters read no trip point.

import {Confidence} from './confidence.js';

/**
 * @typedef {object} GpuReading
 * @property {number|null} currentMhz  Actual clock, never the requested one.
 * @property {number|null} maxMhz      Current ceiling (may be driver-capped).
 * @property {number|null} rp0Mhz      Hardware boost ceiling; the yardstick.
 * @property {boolean} idle            Render/media engines parked.
 *
 * @property {string|null} slowedBy
 *   What the driver says slowed this GT down, already named by the adapter, or null
 *   if nothing did or the platform does not say. A power limit does not count.
 * @property {number|null} throttled Any limit is active — power included.
 */

/** Below this share of the boost ceiling the GPU is notably off its peak. */
const BELOW_MAX_RATIO = 0.75;

const frequencyText = ({currentMhz, rp0Mhz}) =>
    `${currentMhz ?? '?'} / ${rp0Mhz > 0 ? rp0Mhz : '?'} MHz`;

/** Whether there is a ceiling to measure a frequency against. */
const hasCeiling = reading => reading.rp0Mhz > 0;

/**
 * No reading, or an idle engine, which cannot be throttling. A missing boost
 * ceiling is not a reason to stop: the reason flags stand without one.
 *
 * @param {GpuReading|null} reading
 * @returns {import('./monitor.js').Verdict|null}
 */
function guard(reading) {
    if (!reading)
        return {level: Confidence.UNKNOWN, summary: 'No data', detail: ''};
    if (reading.idle)
        // A suspended GPU is not woken to ask for its ceiling.
        return {level: Confidence.IDLE, summary: 'Idle',
            detail: hasCeiling(reading) ? frequencyText(reading) : ''};
    return null;
}

/** @param {number|null} throttled  null where the driver publishes no reasons. */
const reasonBelowMaximum = throttled =>
    throttled === null ? 'this GPU does not report why'
        : throttled === 0 ? 'no limit active'
            : 'P-state, power or current limit';

/**
 * The frequency-shape tier. Takes no context: a warm CPU must not turn a software
 * cap into heat.
 *
 * @param {GpuReading} reading
 * @returns {import('./monitor.js').Verdict}
 */
function assessFrequency(reading) {
    const {currentMhz, maxMhz, rp0Mhz} = reading;

    // Every ratio below would compare with zero and read as nominal.
    if (!hasCeiling(reading))
        return {level: Confidence.UNKNOWN, summary: 'No data', detail: frequencyText(reading)};

    // Both drivers initialise `max_freq` to exactly `rp0`, so a lower value was
    // set by software.
    if (maxMhz !== null && maxMhz < rp0Mhz)
        return {
            level: Confidence.LOW,
            summary: 'Frequency limited',
            detail: `${maxMhz} / ${rp0Mhz} MHz ceiling — set by software, not the hardware`,
        };

    // A ceiling says nothing about what the GPU is doing.
    if (currentMhz === null)
        return {level: Confidence.UNKNOWN, summary: 'No data', detail: frequencyText(reading)};

    if (currentMhz < rp0Mhz * BELOW_MAX_RATIO)
        return {
            level: Confidence.LOW,
            summary: 'Below maximum',
            detail: `${frequencyText(reading)} — ${reasonBelowMaximum(reading.throttled)}`,
        };

    return {level: Confidence.LOW, summary: 'Nominal', detail: frequencyText(reading)};
}

/**
 * Assess one GT, from its reading alone: every signal here is instantaneous.
 *
 * @param {GpuReading|null} reading
 * @param {GpuReading|null|undefined} _previous  Unused.
 * @param {import('./monitor.js').Context} _context  Unused.
 * @returns {import('./monitor.js').Verdict}
 */
export function assessGpu(reading, _previous, _context) {
    const guarded = guard(reading);
    if (guarded) return guarded;

    const frequency = frequencyText(reading);

    // Status is 1 for any limit, and a laptop GPU sits at its power limit (PL1)
    // under nearly every load, so on its own it is not a finding. A driver that
    // does not publish it reads null, which is not a denial.
    //
    // It is read separately from the flags, so a throttle beginning in between
    // can show status 0 beside a reason. The next poll reports it if it is still
    // asserted.
    const limited = reading.throttled !== 0;

    if (limited && reading.slowedBy !== null)
        return {
            level: Confidence.CONFIRMED,
            summary: 'Throttled',
            detail: `${frequency} — slowed down by ${reading.slowedBy}`,
        };

    return assessFrequency(reading);
}
