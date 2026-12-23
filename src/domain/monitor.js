// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Monitor — turns a set of hardware components into the one thing the panel
// needs: a Snapshot. Every decision lives here rather than in the shell adapter,
// so all of it is testable without GNOME.

import {Confidence, isNominal, isThrottling, worstOf} from './confidence.js';

/**
 * How long the panel stays red after the last confirmed throttle event unless
 * told otherwise, so a burst shorter than the poll interval is not missed.
 */
export const LINGER_MS = 30_000;

/**
 * @typedef {object} Verdict          What a rule concludes about one component.
 * @property {import('./confidence.js').Level} level
 * @property {string} summary         Headline, shown beside the title.
 * @property {string} detail          Supporting line; '' to omit.
 * @property {number} [throttlingCount]
 *   Physical CPU cores confirmed throttling. Shown and read out as cores, so
 *   leave it out for anything that is not a CPU.
 *
 * @typedef {object} Context          Shared inputs handed to every rule.
 * @property {number|null} packageTempC  CPU package temperature, if any component reports one.
 * @property {number|null} packageThrottlePointC
 *   The trip point of *that same sensor*, where it publishes one. The pair is
 *   only comparable if it comes from one channel, so both are taken from the
 *   component that supplied the temperature, or neither is.
 * @property {import('./thresholds.js').Thresholds} thresholds
 *
 * @typedef {object} Component        A discovered piece of hardware.
 * @property {string} id              Unique across all components.
 * @property {string} title           Section heading in the popup.
 * @property {() => object|null} read
 * @property {(reading: object|null, previous: object|null|undefined, context: Context) => Verdict} assess
 * @property {(reading: object|null) => number|null} [temperatureC]
 *   Optional projection.  A component that measures the CPU package offers it
 *   here; the first non-null wins and becomes `Context.packageTempC`.
 * @property {(reading: object|null) => number|null} [throttlePointC]
 *   Optional projection, only consulted on the component that won above.  The
 *   temperature and the trip point are only comparable when they describe the
 *   same sensor.
 *
 * @typedef {object} Snapshot
 * @property {import('./confidence.js').Level} level  Worst level, linger applied.
 * @property {boolean} nominal
 * @property {number|null} temperatureC
 * @property {number|null} throttlingCount
 *   How many units are confirmed throttling, from the first component that both
 *   is CONFIRMED and reports a count. A count is a claim about confirmed
 *   throttling, so a verdict below that level cannot supply one even if it
 *   carries the field — and during a linger, when nothing is currently
 *   throttling, there is no count to show.
 * @property {boolean} throttleStarted   True only on the poll that enters CONFIRMED.
 * @property {number|null} lingerUntilMs Clock time the linger expires, or null.
 * @property {({id: string, title: string} & Verdict)[]} components
 */

const RULE_FAILED = Object.freeze({
    level: Confidence.UNKNOWN,
    summary: 'No data',
    detail: 'Assessment failed',
});

/**
 * Both strings are checked too: the popup draws them, and would show "undefined".
 */
const isVerdict = value =>
    value !== null && typeof value === 'object'
    && typeof value.level === 'string'
    && typeof value.summary === 'string'
    && typeof value.detail === 'string';

export class Monitor {
    #components;
    #previous = new Map();
    #previousLevel = null;
    #lastPoll = null;
    #throttledAtMs = null;
    #now;
    #onError;

    /**
     * The clock has no default: `Date.now` can jump backwards across suspend,
     * which would hold the panel red indefinitely.
     *
     * @param {Component[]} components
     * @param {object} options
     * @param {() => number} options.now  Millisecond clock, monotonic.
     * @param {number} [options.lingerMs]
     * @param {(id: string, error: unknown) => void} [options.onError]
     */
    constructor(components, {now, lingerMs = LINGER_MS, onError} = {}) {
        if (typeof now !== 'function')
            throw new TypeError('Monitor requires a monotonic clock: {now: () => number}');
        this.#components = Object.freeze([...components]);
        this.#now = now;
        /** How long a confirmed throttle is held. A change applies at once. */
        this.lingerMs = lingerMs;
        this.#onError = onError;
    }

    /** @returns {readonly Component[]} */
    get components() {
        return this.#components;
    }

    /**
     * Read every component once and derive the panel state.
     *
     * @param {import('./thresholds.js').Thresholds} thresholds
     * @returns {Snapshot}
     */
    poll(thresholds) {
        const readings = this.#components.map(component => this.#read(component));
        const previous = this.#previous;

        // Every rule sees the previous poll, not the one just stored.
        this.#previous = new Map(this.#components.map((component, i) =>
            [component.id, readings[i]]));
        this.#lastPoll = {readings, previous};

        const assessed = this.#assessAll(readings, previous, thresholds, this.#onError);
        this.#openLinger(assessed.worst);

        const level = this.#level(assessed.worst);
        const throttleStarted = isThrottling(level) && !isThrottling(this.#previousLevel);
        this.#previousLevel = level;

        return this.#snapshot(assessed, level, throttleStarted);
    }

    /**
     * Re-answer the last poll against different thresholds. A settings write
     * arrives on every step of a spin button, and must neither read sysfs again
     * nor send a notification.
     *
     * Errors are not reported here. One that only the new thresholds cause is
     * reported by the next poll.
     *
     * @param {import('./thresholds.js').Thresholds} thresholds
     * @returns {Snapshot|null} null before the first poll.
     */
    reassess(thresholds) {
        if (this.#lastPoll === null) return null;
        const {readings, previous} = this.#lastPoll;

        const assessed = this.#assessAll(readings, previous, thresholds, undefined);
        return this.#snapshot(assessed, this.#level(assessed.worst), false);
    }

    /**
     * Run every rule. Reads and writes none of this Monitor's state.
     *
     * @param {(object|null)[]} readings
     * @param {Map<string, object|null>} previous
     * @param {import('./thresholds.js').Thresholds} thresholds
     * @param {((id: string, error: unknown) => void)|undefined} report
     * @returns {{verdicts: Verdict[], packageTempC: number|null,
     *            worst: import('./confidence.js').Level}}
     */
    #assessAll(readings, previous, thresholds, report) {
        const context = {...this.#packageThermal(readings, report), thresholds};
        const verdicts = this.#components.map((component, i) =>
            this.#assess(component, readings[i], previous.get(component.id), context, report));

        return {
            verdicts,
            packageTempC: context.packageTempC,
            worst: worstOf(verdicts.map(verdict => verdict.level)),
        };
    }

    /**
     * Only a poll does this: a reassessment must not move time along.
     *
     * @param {import('./confidence.js').Level} worst
     */
    #openLinger(worst) {
        if (isThrottling(worst)) this.#throttledAtMs = this.#now();
    }

    /**
     * The linger deadline, or null once it has passed. Decided when read, because
     * a reassessment can run after the window closed and before the next poll.
     *
     * @returns {number|null}
     */
    #linger() {
        if (this.#throttledAtMs === null) return null;
        const untilMs = this.#throttledAtMs + this.lingerMs;
        if (this.#now() < untilMs) return untilMs;
        this.#throttledAtMs = null;
        return null;
    }

    /**
     * @param {import('./confidence.js').Level} worst
     * @returns {import('./confidence.js').Level} What the panel should show.
     */
    #level(worst) {
        return this.#linger() !== null ? Confidence.CONFIRMED : worst;
    }

    /**
     * @param {{verdicts: Verdict[], packageTempC: number|null}} assessed
     * @param {import('./confidence.js').Level} level
     * @param {boolean} throttleStarted
     * @returns {Snapshot}
     */
    #snapshot({verdicts, packageTempC}, level, throttleStarted) {
        return {
            level,
            nominal: isNominal(level),
            temperatureC: packageTempC,
            throttlingCount: verdicts.find(verdict =>
                isThrottling(verdict.level) && verdict.throttlingCount > 0)
                ?.throttlingCount ?? null,
            throttleStarted,
            lingerUntilMs: this.#linger(),
            components: this.#components.map((component, i) => ({
                id: component.id,
                title: component.title,
                ...verdicts[i],
            })),
        };
    }

    #read(component) {
        try {
            return component.read() ?? null;
        } catch (error) {
            this.#onError?.(component.id, error);
            return null;
        }
    }

    #assess(component, reading, previousReading, context, report) {
        let verdict;
        try {
            verdict = component.assess(reading, previousReading, context);
        } catch (error) {
            report?.(component.id, error);
            return RULE_FAILED;
        }
        if (isVerdict(verdict)) return verdict;
        report?.(component.id, new TypeError(`assess() returned ${typeof verdict}`));
        return RULE_FAILED;
    }

    /**
     * The shared CPU package temperature and its trip point, both from one
     * sensor: two channels would give a headroom that describes no hardware. If
     * either projection throws, the search moves on.
     *
     * @param {(object|null)[]} readings
     * @param {((id: string, error: unknown) => void)|undefined} report
     * @returns {{packageTempC: number|null, packageThrottlePointC: number|null}}
     */
    #packageThermal(readings, report) {
        for (const [i, component] of this.#components.entries()) {
            if (!component.temperatureC) continue;
            try {
                const tempC = component.temperatureC(readings[i]);
                if (tempC === null || tempC === undefined) continue;
                return {
                    packageTempC: tempC,
                    packageThrottlePointC:
                        component.throttlePointC?.(readings[i]) ?? null,
                };
            } catch (error) {
                report?.(component.id, error);
            }
        }
        return {packageTempC: null, packageThrottlePointC: null};
    }
}
