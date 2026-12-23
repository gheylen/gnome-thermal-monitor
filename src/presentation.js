// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Presentation — how a Snapshot reads on screen. Pure, so every string the user
// can see is covered by plain-Node tests.

import {Confidence, isThrottling} from './domain/confidence.js';

/**
 * What each level is called on screen.  "Throttled" is reserved for the level a
 * hardware counter earns; everything below it describes heat, not throttling.
 *
 * @type {Readonly<Record<import('./domain/confidence.js').Level, string>>}
 */
export const STATES = Object.freeze({
    [Confidence.CONFIRMED]: 'Throttled',
    [Confidence.HIGH]:      'Hot',
    [Confidence.MEDIUM]:    'Warm',
    [Confidence.LOW]:       'Nominal',
    [Confidence.IDLE]:      'Idle',
    [Confidence.UNKNOWN]:   'No data',
});

/**
 * One CSS class per level, shared by the panel button and the popup's state
 * labels, so a shell theme can restyle a level without forking; see
 * stylesheet.css.
 *
 * @type {Readonly<Record<import('./domain/confidence.js').Level, string>>}
 */
export const STYLE_CLASSES = Object.freeze({
    [Confidence.CONFIRMED]: 'ttm-confirmed',
    [Confidence.HIGH]:      'ttm-high',
    [Confidence.MEDIUM]:    'ttm-medium',
    [Confidence.LOW]:       'ttm-low',
    [Confidence.IDLE]:      'ttm-idle',
    [Confidence.UNKNOWN]:   'ttm-unknown',
});

/** Levels that swap the panel's thermometer for a warning sign. */
const ALERT = new Set([Confidence.CONFIRMED, Confidence.HIGH]);

const temperatureText = temperatureC => temperatureC !== null ? `${temperatureC}°C` : '?°C';

/**
 * Shorten `text` to at most `limit` characters. Counted in code points, so the
 * cut cannot split a surrogate pair.
 *
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
export function truncate(text, limit) {
    const characters = [...text];
    return characters.length > limit
        ? `${characters.slice(0, limit).join('')}…`
        : text;
}

/**
 * A heading does not wrap and can hold kernel text, such as xe's `gtidle/name`.
 * Too long a one would push the state label out of its row.
 */
const MAX_TITLE_LENGTH = 40;

/**
 * @param {import('./domain/confidence.js').Level} level
 * @returns {string}
 */
export const stateFor = level => STATES[level] ?? STATES[Confidence.UNKNOWN];

/**
 * @param {import('./domain/confidence.js').Level} level
 * @returns {string}
 */
export const styleClassFor = level => STYLE_CLASSES[level] ?? STYLE_CLASSES[Confidence.UNKNOWN];

/**
 * @param {import('./domain/confidence.js').Level} level
 * @returns {boolean} true when the panel shows the warning sign.
 */
export const isAlert = level => ALERT.has(level);

/** No supported hardware. "?°C" would claim a sensor that could not be read. */
const NOTHING_TO_REPORT = '—';

/** @param {{components?: unknown[]}} snapshot @returns {boolean} */
const foundNothing = ({components}) => Array.isArray(components) && components.length === 0;

/**
 * The panel is held at CONFIRMED for a while after a burst ends, and during that
 * window no component is throttling any more.
 *
 * @param {import('./domain/monitor.js').Snapshot} snapshot
 * @returns {boolean}
 */
const isLingering = ({level, components}) =>
    isThrottling(level) && Array.isArray(components)
    && !components.some(component => isThrottling(component.level));

/**
 * The top-bar text: package temperature and, when the CPU is throttling, how
 * many cores.
 *
 * @param {import('./domain/monitor.js').Snapshot} snapshot
 * @param {boolean} [showTemperature]
 * @returns {string} '' for the icon alone.
 */
export function panelLabel(snapshot, showTemperature = true) {
    if (!showTemperature) return '';
    if (foundNothing(snapshot)) return NOTHING_TO_REPORT;
    const {temperatureC, throttlingCount} = snapshot;
    const count = throttlingCount ? ` (${throttlingCount})` : '';
    return `${temperatureText(temperatureC)}${count}`;
}

/**
 * Screen-reader text for the panel button, which otherwise carries its state in
 * an icon and a colour.
 *
 * @param {import('./domain/monitor.js').Snapshot} snapshot
 * @returns {string}
 */
export function panelAccessibleName(snapshot) {
    if (foundNothing(snapshot))
        return 'Thermal throttle monitor: no supported hardware found';

    const {level, temperatureC, throttlingCount} = snapshot;
    const state = isLingering(snapshot) ? 'throttled moments ago' : stateFor(level).toLowerCase();
    const temperature = temperatureC !== null ? `, CPU ${temperatureC} degrees Celsius` : '';
    const count = throttlingCount
        ? `, ${throttlingCount} core${throttlingCount === 1 ? '' : 's'} throttled`
        : '';
    return `Thermal throttle monitor: ${state}${temperature}${count}`;
}

/**
 * Why the panel is red while every component below reads calm.
 *
 * @param {import('./domain/monitor.js').Snapshot} snapshot
 * @returns {string} '' when the panel needs no explaining.
 */
export const lingerNote = snapshot =>
    isLingering(snapshot) ? 'Throttled recently, none seen at the last check' : '';

/**
 * The heading for one component's row. It is a single line, so whitespace inside
 * kernel text is collapsed.
 *
 * @param {string} title
 * @returns {string}
 */
export function sectionTitle(title) {
    const collapsed = (title ?? '').replace(/\s+/g, ' ').trim();
    if (collapsed === '') return 'Unknown component';
    return truncate(collapsed, MAX_TITLE_LENGTH);
}

/**
 * One component's popup row, as the parts the shell adapter lays out.
 *
 * `reading` is the rule's own headline, dropped where it would only repeat the
 * state beside it ("Idle … Idle").  `spoken` is the whole row as one sentence,
 * because a screen reader is given the row rather than its labels.
 *
 * @param {{title: string} & import('./domain/monitor.js').Verdict} component
 * @returns {{title: string, reading: string, state: string, detail: string, spoken: string}}
 */
export function componentRow({title, level, summary, detail}) {
    const heading = sectionTitle(title);
    const state = stateFor(level);
    const reading = summary === state ? '' : summary;
    return {
        title: heading,
        reading,
        state,
        detail,
        spoken: `${heading}: ${[state, reading, detail].filter(Boolean).join(', ')}`,
    };
}

/**
 * The title and body of the "something is throttling" notification.
 *
 * @param {import('./domain/monitor.js').Snapshot} snapshot
 * @returns {{title: string, body: string}}
 */
export function throttleNotification({components}) {
    const culprit = (components ?? []).find(component => isThrottling(component.level));
    return {
        title: 'Throttling detected',
        body: culprit
            ? `${sectionTitle(culprit.title)}: ${culprit.detail || culprit.summary}`
            : 'A component is throttling.',
    };
}

/**
 * Whether a poll deserves a notification: throttling began, and the last one was
 * long enough ago.  A machine that throttles in bursts begins again every minute.
 *
 * Both times are wall-clock, since the monotonic clock stops while the machine
 * sleeps.  A clock that was set back must not silence notifications.
 *
 * @param {import('./domain/monitor.js').Snapshot} snapshot
 * @param {number|null} lastNotifiedMs  Null when none was sent yet.
 * @param {number} nowMs
 * @param {number} intervalMs
 * @returns {boolean}
 */
export const notificationDue = ({throttleStarted}, lastNotifiedMs, nowMs, intervalMs) =>
    throttleStarted && (lastNotifiedMs === null || nowMs < lastNotifiedMs
        || nowMs - lastNotifiedMs >= intervalMs);
