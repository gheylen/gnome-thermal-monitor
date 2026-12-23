// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Confidence — how certain a verdict is. A thermal event counter is proof and a
// capped frequency is a hint, and the panel must not present the second as the
// first. How a level looks is src/presentation.js's business.

/** @typedef {typeof Confidence[keyof typeof Confidence]} Level */

export const Confidence = Object.freeze({
    /**
     * The hardware said so: the CPU's thermal (TCC) event counter, or a
     * GPU driver's throttle reason flags. Proof, and the only level that is.
     */
    CONFIRMED: 'confirmed',
    /**
     * A thermal limit an AMD GPU reports, a sensor at its own trip point, the custom
     * "hot" temperature, or the assumed one on a CPU without a trip point.
     */
    HIGH: 'high',
    /**
     * A sensor within 10 °C of its trip point or past its platform's target, the
     * custom "warm" temperature, or the assumed one.
     */
    MEDIUM: 'medium',
    /**
     * No thermal cause established. A software frequency cap belongs here: it is
     * the user's own power policy.
     */
    LOW: 'low',
    /** The component is inactive, so there is nothing to throttle. */
    IDLE: 'idle',
    /** No usable sensor data. */
    UNKNOWN: 'unknown',
});

/**
 * Worst first.  UNKNOWN ranks above IDLE deliberately: "we cannot tell" is a
 * worse thing to report than "it is confirmed asleep".
 *
 * @type {readonly Level[]}
 */
export const SEVERITY_ORDER = Object.freeze([
    Confidence.CONFIRMED,
    Confidence.HIGH,
    Confidence.MEDIUM,
    Confidence.LOW,
    Confidence.UNKNOWN,
    Confidence.IDLE,
]);

/** Levels that "Hide When Nominal" hides. */
const NOMINAL = new Set([Confidence.LOW, Confidence.IDLE, Confidence.UNKNOWN]);

/**
 * The worst level present; UNKNOWN for an empty set.
 *
 * @param {Iterable<Level>} levels
 * @returns {Level}
 */
export function worstOf(levels) {
    const present = new Set(levels);
    return SEVERITY_ORDER.find(level => present.has(level)) ?? Confidence.UNKNOWN;
}

/**
 * Strictly worse: equal levels are not worse than each other.
 *
 * @param {Level} level
 * @param {Level} than
 * @returns {boolean}
 */
export function isWorse(level, than) {
    return level !== than && worstOf([level, than]) === level;
}

/**
 * @param {Level} level
 * @returns {boolean} true when the level warrants no attention.
 */
export function isNominal(level) {
    return NOMINAL.has(level);
}

/**
 * @param {Level} level
 * @returns {boolean} true only for hardware-confirmed throttling.
 */
export function isThrottling(level) {
    return level === Confidence.CONFIRMED;
}
