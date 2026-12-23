// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// CPU throttle rules.
//
// The headline signal is the number of cores that entered a thermal throttle
// since the previous poll. Only the chip itself sets that bit, which makes it
// proof rather than inference — one of the two signals in this extension that
// earn CONFIRMED (the other is the GPU drivers' throttle reason flags; see
// src/domain/gpu.js).
//
// Two counters from `therm_throt.c`, for each core and for the package:
//
//   *_throttle_count          moves when an interrupt finds it throttling
//   *_throttle_total_time_ms  moves when an episode ends
//
// They must stay independent. The kernel counts an episode more than 10 °C below
// TjMax but never times it, so a count without a duration is normal. Every CPU
// counts the package's events for itself, and the kernel may direct the interrupt
// to one of them, so the question there is "did any move", never "how many".
//
// The kernel calls the bit behind them THERM_STATUS_PROCHOT, but it is the SDM's
// Thermal Status, and not the external PROCHOT# pin, which need not be thermal.
//
// When no counter moved, the verdict falls back to the temperature tier, which
// never exceeds HIGH. A CPU without counters (AMD's k10temp) reports an empty
// core array and always lands there.

import {Confidence} from './confidence.js';
import {assessHeadroom, tightestSensor} from './temperature.js';
import {ASSUMED_THRESHOLDS, NO_THRESHOLDS} from './thresholds.js';

/**
 * A throttle episode's length, in the units a person would use for it.
 *
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
    if (ms < 1000) return `${ms} ms`;
    const seconds = ms / 1000;
    return seconds < 10 ? `${seconds.toFixed(1)} s` : `${Math.round(seconds)} s`;
}

/**
 * @typedef {object} CpuCounters
 * @property {number|null} episodes   `*_throttle_count`, or null if unreadable.
 * @property {number|null} totalMs    `*_throttle_total_time_ms`, or null.
 *
 * @typedef {object} CpuReading
 * @property {CpuCounters[][]} cores
 *   One entry per physical core, each holding that core's counters — one per
 *   logical CPU that reports them, indexed consistently across polls.
 * @property {number|null} [throttlePointC]
 *   The temperature at which this CPU's hardware throttles. Absent where the driver
 *   does not publish one.
 * @property {{label: string|null, tempC: number|null, throttlePointC: number|null,
 *             targetC: number|null}[]} [coreTemps]
 *   One entry per core sensor the driver publishes, each with its own trip
 *   point. Absent where there are none — the thermal-zone fallback, and AMD,
 *   whose per-CCD channels carry no trip point to measure against.
 * @property {number|null} [targetC]
 *   The package sensor's `tempN_max`, the maximum recommended for it. Null where
 *   the part publishes none.
 * @property {CpuCounters[]} [packageCounters]
 *   The `package_throttle_*` pair as each logical CPU reports it.
 * @property {number|null} packageTempC
 */

/**
 * Did this pair of readings, from one logical CPU, show the counter advance?
 *
 * @param {number|null} now
 * @param {number|null} before
 * @returns {boolean}
 */
const advanced = (now, before) => now !== null && before !== null && now > before;

/**
 * Compare each CPU of a core, or of the package, with its own previous values. The
 * kernel keeps these counters per logical CPU, so siblings drift apart across an
 * offline/online cycle, and comparing one with another would read that drift as a
 * throttle. A counter that went backwards is a reset, not an event.
 *
 * @param {CpuCounters[]|undefined} current
 * @param {CpuCounters[]|null|undefined} previous
 * @returns {{began: boolean, endedMs: number}}
 *   `began` if any CPU entered a throttle; `endedMs` is how much throttled time
 *   the busiest CPU banked during this interval, or 0 if none did. Not one
 *   episode's length: `total_time_ms` is an accumulator, so a poll that spans
 *   several short episodes reports their sum. See `assessCpu`.
 */
function counterDelta(current, previous) {
    if (!current || !previous || current.length !== previous.length) return {began: false, endedMs: 0};

    let began = false;
    let endedMs = 0;
    for (let i = 0; i < current.length; i++) {
        if (advanced(current[i].episodes, previous[i].episodes)) began = true;
        if (advanced(current[i].totalMs, previous[i].totalMs))
            endedMs = Math.max(endedMs, current[i].totalMs - previous[i].totalMs);
    }
    return {began, endedMs};
}

/**
 * @param {CpuCounters[][]} current
 * @param {CpuCounters[][]|null|undefined} previous
 * @returns {{cores: number, endedMs: number}}
 *   How many cores threw a throttle, and the most throttled time any one of
 *   them banked over the interval.
 */
function throttlingCores(current, previous) {
    if (!previous || current.length !== previous.length) return {cores: 0, endedMs: 0};

    let cores = 0;
    let endedMs = 0;
    for (let i = 0; i < current.length; i++) {
        const {began, endedMs: ended} = counterDelta(current[i], previous[i]);
        if (began) cores++;
        endedMs = Math.max(endedMs, ended);
    }
    return {cores, endedMs};
}

/**
 * @param {CpuReading|null} reading
 * @param {CpuReading|null|undefined} previous
 * @param {import('./monitor.js').Context} context
 * @returns {import('./monitor.js').Verdict}
 */
export function assessCpu(reading, previous, {thresholds}) {
    if (!reading)
        return {level: Confidence.UNKNOWN, summary: 'No data', detail: ''};

    const {packageTempC: tempC} = reading;
    const summary = tempC !== null ? `${tempC}°C` : '?°C';
    const total = reading.cores.length;
    const {cores, endedMs} = throttlingCores(reading.cores, previous?.cores);

    const confirmed = {level: Confidence.CONFIRMED, summary};
    const worstCore = endedMs > 0 ? ` (worst core: ${formatDuration(endedMs)})` : '';

    if (cores > 0)
        return {
            ...confirmed,
            detail: `${cores} of ${total} cores throttled since the last check${worstCore}`,
            throttlingCount: cores,
        };

    // The package's sensor tripped and no core's did: one event, so no count.
    const cpuPackage = counterDelta(reading.packageCounters, previous?.packageCounters);
    if (cpuPackage.began)
        return {...confirmed, detail: `CPU package throttled since the last check${worstCore}`};

    // No core entered a throttle, but one was still in it until a moment ago.
    //
    // `total_time_ms` is an accumulator the kernel advances at the de-assert: the
    // figure sums every episode that ended in this interval, and can exceed the
    // poll interval.
    if (endedMs > 0)
        return {...confirmed, detail: `Throttling ended since the last check${worstCore}`};
    if (cpuPackage.endedMs > 0)
        return {...confirmed, detail: 'CPU package stopped throttling since the last check '
            + `(after ${formatDuration(cpuPackage.endedMs)})`};

    // The cores are still evidence when the package sensor cannot be read.
    const tightest = tightestSensor([
        // No label: this reading is already the number on the panel.
        {
            label: null,
            tempC: reading.packageTempC,
            throttlePointC: reading.throttlePointC,
            targetC: reading.targetC,
        },
        ...reading.coreTemps ?? [],
    ]);
    if (tempC === null && tightest === null)
        return {level: Confidence.UNKNOWN, summary, detail: 'Temperature unreadable'};

    // Without counters, the absence of a throttle here proves nothing. AMD has none, and
    // Linux makes none where the firmware takes the interrupt (`intel_init_thermal()`).
    const silence = total === 0 ? ['this system does not report CPU throttling'] : [];

    // The custom temperatures judge the panel's figure: a warning about a sensor
    // the user cannot see would have no visible cause.
    if (tightest === null && thresholds === NO_THRESHOLDS) {
        const level = assumedLevel(tempC);
        const {warnC, critC} = ASSUMED_THRESHOLDS;
        return {level, summary, detail: ['No throttle point published, so judged by a typical '
            + `${level === Confidence.HIGH ? critC : warnC}°C`, ...silence].join(' — ')};
    }

    const {level, clauses} = assessHeadroom(tightest, tempC, thresholds);
    if (clauses.length === 0) clauses.push('No throttle point published');
    return {level, summary, detail: [...clauses, ...silence].join(' — ')};
}

/** A temperature with neither a throttle point nor a preference to judge it by. */
const assumedLevel = tempC =>
    ASSUMED_THRESHOLDS.isCritical(tempC) ? Confidence.HIGH
        : ASSUMED_THRESHOLDS.isWarm(tempC) ? Confidence.MEDIUM
            : Confidence.LOW;
