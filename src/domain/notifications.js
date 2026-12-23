// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Which poll deserves a notification.

import {isThrottling} from './confidence.js';

/**
 * One notification for each stretch of throttling, and at most one per interval.
 * A stretch that begins too soon after the last one is announced when the interval
 * ends, if the hardware is still throttling by then.
 */
export class NotificationGate {
    #lastMs = null;
    #pending = false;

    /**
     * Wall-clock time, since the monotonic clock stops while the machine sleeps. A
     * clock that was set back must not silence notifications.
     *
     * @param {import('./monitor.js').Snapshot} snapshot
     * @param {number} nowMs
     * @param {number|null} intervalMs  null while notifications are off, which leaves a
     *   stretch to be announced if they are switched on before it ends.
     * @returns {boolean} true if this poll should be announced.
     */
    admits({level, throttleStarted, components}, nowMs, intervalMs) {
        if (throttleStarted) this.#pending = true;
        else if (!isThrottling(level)) this.#pending = false;

        // During the linger the level still says so, but no component does.
        const throttling = components.some(component => isThrottling(component.level));
        const sinceLastMs = this.#lastMs === null ? Infinity : nowMs - this.#lastMs;
        const tooSoon = sinceLastMs >= 0 && sinceLastMs < intervalMs;
        if (!this.#pending || !throttling || tooSoon || intervalMs === null) return false;

        this.#pending = false;
        this.#lastMs = nowMs;
        return true;
    }
}
