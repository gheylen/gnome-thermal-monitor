// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The rule for a GPU that publishes temperatures and trip points: today, amdgpu. One
// that publishes a flag for each reason is judged by src/domain/gpu.js.

import {Confidence, worstOf} from './confidence.js';
import {assessHeadroom, hottestSensor, tightestSensor} from './temperature.js';

/**
 * @typedef {object} GpuTemperatureReading
 * @property {boolean} idle  The card is suspended, and was not woken to be read.
 * @property {import('./temperature.js').Sensor[]} sensors
 *   One per labelled hwmon channel — "edge", "junction", "mem".
 * @property {number|null} currentMhz  The gfx clock, where the driver says.
 * @property {string|null} thermalLimit
 *   The thermal limit that the card says is holding it back, or null.
 */

/**
 * Never above HIGH. The clock is shown and not judged: amdgpu publishes no maximum to
 * compare it with.
 *
 * @param {GpuTemperatureReading|null} reading
 * @param {GpuTemperatureReading|null|undefined} _previous  Unused.
 * @param {import('./monitor.js').Context} context
 * @returns {import('./monitor.js').Verdict}
 */
export function assessGpuTemperature(reading, _previous, {thresholds}) {
    if (!reading)
        return {level: Confidence.UNKNOWN, summary: 'No data', detail: ''};

    if (reading.idle)
        return {level: Confidence.IDLE, summary: 'Idle', detail: 'Suspended'};

    const clock = reading.currentMhz !== null ? `${reading.currentMhz} MHz` : null;
    const tightest = tightestSensor(reading.sensors);
    // An APU publishes no trip point, which leaves its hottest channel to show.
    const shown = tightest ?? hottestSensor(reading.sensors);
    if (shown === null)
        return {level: Confidence.UNKNOWN, summary: 'No data', detail: clock ?? ''};

    // The panel shows the CPU's temperature, so this row carries its own.
    const summary = `${shown.tempC}°C`;

    // The custom temperatures judge the channel shown in this row.
    const {level, clauses} = assessHeadroom(tightest, shown.tempC, thresholds);
    const limit = reading.thermalLimit !== null ? `Thermal limit: ${reading.thermalLimit}` : null;
    const unjudged = tightest === null ? 'No throttle point published' : null;
    return {
        level: limit !== null ? worstOf([level, Confidence.HIGH]) : level,
        summary,
        detail: [limit, unjudged, ...clauses, clock].filter(Boolean).join(' — '),
    };
}
