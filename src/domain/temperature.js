// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Headroom below a trip point, for any sensor that publishes one: coretemp per
// core and package, k10temp once, amdgpu per edge, junction and memory channel.

import {Confidence, isWorse, worstOf} from './confidence.js';

/**
 * @typedef {object} Sensor        One channel, and the two or three numbers it
 *                                 publishes about itself.
 * @property {string|null} label   What to call it, or null for the channel whose
 *   reading is already on the panel and so needs no attribution.
 * @property {number|null} tempC
 * @property {number|null} throttlePointC  Where this channel's hardware throttles.
 * @property {number|null} [targetC]
 *   The maximum temperature recommended for it, where the driver says.
 * @property {string} [limit]
 *   What `throttlePointC` is, where it is not the throttle point itself.
 */

/**
 * How close to a trip point counts as near. The number is the kernel's own: on
 * the assert interrupt `therm_throt.c` returns early `if (temp > 10)`, as "not
 * close to PROCHOT".
 */
export const NEAR_THROTTLE_C = 10;

/**
 * The sensor with the least headroom, each measured against its own trip point.
 *
 * One channel cannot stand for the others: `coretemp.c` reads the package's own
 * sensor rather than the hottest core, and an amdgpu junction can sit well above
 * the edge.
 *
 * @param {Sensor[]} sensors
 * @returns {{label: string|null, tempC: number, throttlePointC: number,
 *            targetC: number|null}|null}
 */
export function tightestSensor(sensors) {
    const candidates = sensors.filter(
        ({tempC, throttlePointC}) => tempC !== null && throttlePointC > 0);

    if (candidates.length === 0) return null;
    return candidates.reduce((tightest, sensor) =>
        sensor.throttlePointC - sensor.tempC < tightest.throttlePointC - tightest.tempC
            ? sensor
            : tightest);
}

/**
 * For sensors that publish no trip point to measure against.
 *
 * @template {{tempC: number|null}} T
 * @param {T[]} sensors
 * @returns {T|null} null if none could be read.
 */
export function hottestSensor(sensors) {
    const readable = sensors.filter(({tempC}) => tempC !== null);
    if (readable.length === 0) return null;
    return readable.reduce((hottest, sensor) => sensor.tempC > hottest.tempC ? sensor : hottest);
}

/**
 * At or past the recommended maximum, Intel's Tcontrol. On some parts the offset
 * in `MSR_IA32_TEMPERATURE_TARGET` is zero, so the target equals the trip point
 * and says nothing more.
 *
 * @param {{tempC: number, throttlePointC: number, targetC?: number|null}} sensor
 * @returns {boolean}
 */
function pastTarget({tempC, throttlePointC, targetC}) {
    return targetC !== null && targetC !== undefined && targetC > 0
        && targetC < throttlePointC && tempC >= targetC;
}

/**
 * What the hardware alone makes of this sensor. The target can only add a
 * warning: it can lie closer to the trip point than `NEAR_THROTTLE_C`.
 *
 * @param {{tempC: number, throttlePointC: number, targetC?: number|null}|null} tightest
 * @returns {import('./confidence.js').Level}
 */
export function temperatureLevel(tightest) {
    if (tightest === null) return Confidence.LOW;
    const headroom = tightest.throttlePointC - tightest.tempC;

    if (headroom <= 0) return Confidence.HIGH;
    if (headroom <= NEAR_THROTTLE_C || pastTarget(tightest)) return Confidence.MEDIUM;
    return Confidence.LOW;
}

/**
 * One sensor's distance from its trip point, in words. A labelled sensor is one
 * the panel does not show, so its line names it and its reading.
 *
 * @param {{label: string|null, tempC: number, throttlePointC: number,
 *          targetC?: number|null}} sensor
 * @returns {string}
 */
export function describeHeadroom(sensor) {
    const {label, tempC, throttlePointC, limit = 'throttle point'} = sensor;
    const headroom = throttlePointC - tempC;
    const target = pastTarget(sensor)
        ? ` and past the recommended maximum (${sensor.targetC}°C)`
        : '';

    if (label === null) {
        return headroom <= 0
            ? `At the ${limit} (${throttlePointC}°C)${target}`
            : `${headroom}°C below the ${limit} (${throttlePointC}°C)${target}`;
    }
    return headroom <= 0
        ? `${label} at its ${limit} (${throttlePointC}°C)${target}`
        : `${label} at ${tempC}°C, ${headroom}°C below its ${limit} `
            + `(${throttlePointC}°C)${target}`;
}

/**
 * The verdict on temperature alone: the worse of what the hardware says (headroom
 * below its trip point) and what the user asked for (the custom temperatures).
 * The wording says which of the two raised it.
 *
 * @param {ReturnType<typeof tightestSensor>} tightest
 * @param {number|null} preferenceTempC  What the user's thresholds judge.
 * @param {import('./thresholds.js').Thresholds} thresholds
 * @returns {{level: import('./confidence.js').Level, clauses: string[]}}
 *   `clauses` are this tier's parts of the detail line, in order, with the
 *   unsayable ones already dropped.
 */
export function assessHeadroom(tightest, preferenceTempC, thresholds) {
    const hardware = temperatureLevel(tightest);
    const user = thresholds.isCritical(preferenceTempC) ? Confidence.HIGH
        : thresholds.isWarm(preferenceTempC) ? Confidence.MEDIUM
            : Confidence.LOW;

    return {
        level: worstOf([hardware, user]),
        clauses: [
            // Useful at every level, whether or not anything is wrong.
            tightest === null ? null : describeHeadroom(tightest),
            !isWorse(user, hardware) ? null
                : `reached your ${user === Confidence.HIGH
                    ? thresholds.critC : thresholds.warnC}°C setting`,
        ].filter(Boolean),
    };
}
