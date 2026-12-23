// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Every string the user can see, and the CSS contract the stylesheet answers to.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

import {Confidence} from '../src/domain/confidence.js';
import {
    STATES, STYLE_CLASSES, componentRow, isAlert, lingerNote, panelAccessibleName,
    panelLabel, stateFor, styleClassFor, throttleNotification,
} from '../src/presentation.js';

const ALL_LEVELS = Object.values(Confidence);
const snapshot = ({level = Confidence.LOW, ...over} = {}) =>
    ({level, temperatureC: 72, throttlingCount: null, components: [{level}], ...over});

test('every level has a distinct state name and style class', () => {
    for (const table of [STATES, STYLE_CLASSES]) {
        assert.deepEqual(Object.keys(table).sort(), [...ALL_LEVELS].sort());
        assert.equal(new Set(Object.values(table)).size, ALL_LEVELS.length);
    }
});

test('only the level a hardware counter earns is called throttled', () => {
    const throttled = ALL_LEVELS.filter(level => /throttl/i.test(stateFor(level)));
    assert.deepEqual(throttled, [Confidence.CONFIRMED]);
});

test('an unrecognised level degrades to the unknown presentation', () => {
    assert.equal(stateFor('nonsense'), STATES[Confidence.UNKNOWN]);
    assert.equal(styleClassFor('nonsense'), STYLE_CLASSES[Confidence.UNKNOWN]);
});

test('the stylesheet defines every class the presentation can emit', () => {
    const stylesheet = readFileSync(new URL('../stylesheet.css', import.meta.url), 'utf8');
    for (const className of Object.values(STYLE_CLASSES))
        assert.match(stylesheet, new RegExp(`\\.${className}\\b`), `${className} is styled`);
});

test('the panel label shows the temperature and the core count', () => {
    assert.equal(panelLabel(snapshot()), '72°C');
    assert.equal(panelLabel(snapshot({level: Confidence.CONFIRMED, temperatureC: 92, throttlingCount: 3})),
        '92°C (3)');
});

test('the warning sign marks exactly the levels worth looking at', () => {
    assert.deepEqual(ALL_LEVELS.filter(isAlert).sort(), ['confirmed', 'high']);
});

test('a missing temperature is shown as unknown, not as zero', () => {
    assert.equal(panelLabel(snapshot({temperatureC: null})), '?°C');
    assert.equal(panelLabel(snapshot({temperatureC: 0})), '0°C');
});

test('the accessible name speaks the state that the glyph and colour show', () => {
    assert.equal(panelAccessibleName(snapshot({level: Confidence.CONFIRMED, temperatureC: 92})),
        'Thermal throttle monitor: throttled, CPU 92 degrees Celsius');
    assert.equal(panelAccessibleName(snapshot({level: Confidence.UNKNOWN, temperatureC: null})),
        'Thermal throttle monitor: no data');
});

// A VM or a container has no coretemp, no DRM node and no accel device at all.
// "?°C" there claims a temperature somewhere that could not be read — a sentence
// about hardware that is not present, from an extension whose whole premise is
// not saying more than it knows.
test('a machine with no supported hardware is not reported as an unread sensor', () => {
    const empty = snapshot({level: Confidence.UNKNOWN, temperatureC: null, components: []});
    assert.equal(panelLabel(empty), '—');
    assert.doesNotMatch(panelLabel(empty), /\?/, 'a question mark implies a sensor');
    assert.equal(panelAccessibleName(empty),
        'Thermal throttle monitor: no supported hardware found');
});

test('a component that exists but cannot be read still reports as unread', () => {
    // The other half of the distinction: here there *is* a sensor, and "?°C" is
    // exactly right.
    const unreadable = snapshot({
        level: Confidence.UNKNOWN,
        temperatureC: null,
        components: [{id: 'cpu:intel', title: 'CPU', level: Confidence.UNKNOWN,
            summary: 'No data', detail: 'Temperature unreadable'}],
    });
    assert.equal(panelLabel(unreadable), '?°C');
    assert.match(panelAccessibleName(unreadable), /no data$/);
});

// The panel writes the core count as "(3)", which a screen reader announces as
// a bare number in brackets — or as nothing at all. A sighted user should not be
// the only one who learns how much of the CPU is throttling.
test('the throttling core count is spoken, not just shown', () => {
    const spoken = panelAccessibleName(
        snapshot({level: Confidence.CONFIRMED, temperatureC: 92, throttlingCount: 3}));
    assert.equal(spoken,
        'Thermal throttle monitor: throttled, CPU 92 degrees Celsius, 3 cores throttled');
    assert.doesNotMatch(spoken, /\(/, 'brackets are a visual device');
});

test('one throttling core is spoken in the singular', () => {
    assert.match(
        panelAccessibleName(snapshot({level: Confidence.CONFIRMED, throttlingCount: 1})),
        /, 1 core throttled$/);
});

test('no count is spoken when nothing reports one', () => {
    for (const count of [null, undefined, 0])
        assert.doesNotMatch(
            panelAccessibleName(snapshot({throttlingCount: count})), /core/,
            `for ${String(count)}`);
});

test('the panel label shows a count only when there is one', () => {
    for (const count of [null, undefined, 0])
        assert.equal(panelLabel(snapshot({temperatureC: 72, throttlingCount: count})), '72°C',
            `for ${String(count)}`);
    assert.equal(
        panelLabel(snapshot({level: Confidence.CONFIRMED, temperatureC: 92, throttlingCount: 12})),
        '92°C (12)');
});

test('every level is spoken distinctly, and none of them leaks a CSS class', () => {
    const spoken = ALL_LEVELS.map(level => panelAccessibleName(snapshot({level})));
    for (const [i, text] of spoken.entries())
        assert.doesNotMatch(text, /ttm-/, `for ${ALL_LEVELS[i]}`);
    assert.equal(new Set(spoken).size, ALL_LEVELS.length,
        'each level must be distinguishable by ear');
});

const row = over => componentRow({title: 'CPU', level: Confidence.CONFIRMED,
    summary: '92°C', detail: '3 of 8 cores throttled', ...over});

test('a component renders as a title, a reading, a state and a detail', () => {
    assert.deepEqual(row(), {
        title: 'CPU',
        reading: '92°C',
        state: 'Throttled',
        detail: '3 of 8 cores throttled',
        spoken: 'CPU: Throttled, 92°C, 3 of 8 cores throttled',
    });
});

test('a summary that only repeats the state is dropped', () => {
    const idle = row({level: Confidence.IDLE, summary: 'Idle', detail: ''});
    assert.equal(idle.reading, '');
    assert.equal(idle.spoken, 'CPU: Idle', 'and is not spoken twice either');
});

// The panel holds red for a while after a burst. Without a word about it, the
// popup would list nothing but calm components under a red indicator.
test('a lingering panel explains itself, and nothing else does', () => {
    const component = level => ({id: 'cpu', title: 'CPU', level, summary: '60°C', detail: ''});
    const held = snapshot({level: Confidence.CONFIRMED, components: [component(Confidence.LOW)]});
    assert.equal(lingerNote(held), 'Throttled recently, none seen at the last check');
    assert.match(panelAccessibleName(held), /: throttled moments ago, CPU 72/);

    const live = snapshot({level: Confidence.CONFIRMED,
        components: [component(Confidence.LOW), component(Confidence.CONFIRMED)]});
    assert.equal(lingerNote(live), '', 'a component that is throttling speaks for itself');
    assert.equal(lingerNote(snapshot({components: [component(Confidence.LOW)]})), '');
});

// The README is where a user looks up what the panel just told them.
test('the README explains every state by the name the popup uses', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    for (const state of Object.values(STATES))
        assert.match(readme, new RegExp(`^\\|.*\\*\\*${state}\\*\\*`, 'm'), state);
});

const stylesheet = () => readFileSync(new URL('../stylesheet.css', import.meta.url), 'utf8');

// The stylesheet and the code that names its classes are two hand-maintained
// lists. A class the code emits with no rule renders as unstyled panel text and
// looks like "nothing to report"; a rule nothing emits is dead weight shipped to
// every user. Neither shows up in a test that only checks the classes it knows.
test('every class the extension emits has a rule, and every rule is emitted', () => {
    const adapter = readFileSync(new URL('../extension.js', import.meta.url), 'utf8');
    const declared = new Set(
        [...stylesheet().matchAll(/\.(ttm-[\w-]+)/g)].map(match => match[1]));
    const emitted = new Set([
        ...ALL_LEVELS.map(styleClassFor),
        ...[...adapter.matchAll(/'(ttm-[\w-]+)'/g)].map(match => match[1]),
    ]);
    assert.deepEqual([...declared].sort(), [...emitted].sort());
});

/** WCAG 2 relative luminance contrast between two #rrggbb colours. */
function contrast(a, b) {
    const [dark, light] = [a, b].map(hex => {
        const [r, g, blue] = [1, 3, 5]
            .map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
            .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
    }).sort((x, y) => x - y);
    return (light + 0.05) / (dark + 0.05);
}

/** The value of one property in the rule for `selector`. */
function declared(selector, property) {
    const body = stylesheet().split(`${selector} {`)[1]?.split('}')[0];
    return body?.match(new RegExp(`(?:^|[\\s;])${property}:\\s*(#[0-9a-f]{6})`))?.[1];
}

// WCAG AA: 4.5:1 for text. A pill carries its own background, so it reads the
// same whatever theme is behind it.
test('text on every filled pill is readable', () => {
    for (const pill of ['.ttm-panel.ttm-confirmed', '.ttm-state.ttm-confirmed',
        '.ttm-state.ttm-high', '.ttm-state.ttm-medium']) {
        const ratio = contrast(declared(pill, 'color'), declared(pill, 'background-color'));
        assert.ok(ratio >= 4.5, `${pill} is ${ratio.toFixed(2)}:1`);
    }
});

// The panel is black in GNOME's dark style and white in its light one. An
// inferred level keeps the panel's own text colour and adds an outline, which
// needs 3:1 as a graphic against both.
test('the panel outline of an inferred level shows on a dark and a light panel', () => {
    for (const outline of ['.ttm-panel.ttm-high', '.ttm-panel.ttm-medium']) {
        assert.equal(declared(outline, 'color'), undefined, 'the text is not tinted');
        for (const panel of ['#000000', '#ffffff']) {
            const ratio = contrast(declared(outline, 'border-color'), panel);
            assert.ok(ratio >= 3, `${outline} on ${panel} is ${ratio.toFixed(2)}:1`);
        }
    }
});

test('secondary text is readable in a dark and a light popup', () => {
    const adapter = readFileSync(new URL('../extension.js', import.meta.url), 'utf8');
    const opacity = Number(adapter.match(/DIM_OPACITY = (\d+);/)[1]) / 255;
    // The text and popup colours of GNOME's own theme.
    for (const [text, popup] of [['#ffffff', '#36363a'], ['#222226', '#fafafb']]) {
        const channel = (hex, at) => parseInt(hex.slice(at, at + 2), 16);
        const blend = [1, 3, 5].map(at =>
            Math.round(channel(text, at) * opacity + channel(popup, at) * (1 - opacity)));
        const seen = `#${blend.map(value => value.toString(16).padStart(2, '0')).join('')}`;
        const ratio = contrast(seen, popup);
        assert.ok(ratio >= 4.5, `${seen} on ${popup} is ${ratio.toFixed(2)}:1`);
    }
});

test('only a confirmed throttle fills the panel pill', () => {
    const filled = ALL_LEVELS.filter(level =>
        declared(`.ttm-panel.${styleClassFor(level)}`, 'background-color'));
    assert.deepEqual(filled, [Confidence.CONFIRMED]);
});

// ── Notifications ──────────────────────────────────────────────────────────

test('the notification names the component that is throttling', () => {
    const {title, body} = throttleNotification({components: [
        {title: 'CPU', level: Confidence.LOW, summary: '70°C', detail: 'Nominal'},
        {title: 'GPU — Render', level: Confidence.CONFIRMED, summary: 'Throttled',
            detail: '1900 / 2050 MHz — slowed down by heat'},
    ]});
    assert.equal(title, 'Throttling detected');
    assert.equal(body, 'GPU — Render: 1900 / 2050 MHz — slowed down by heat');
});

test('a component with no detail falls back to its summary', () => {
    assert.equal(throttleNotification({components: [
        {title: 'CPU', level: Confidence.CONFIRMED, summary: '92°C', detail: ''},
    ]}).body, 'CPU: 92°C');
});

// HIGH is inference; only a hardware counter is a throttle. The notification
// fires on the Monitor's confirmed edge, so anything short of it is not the
// component being reported.
test('only a confirmed component is named', () => {
    const body = throttleNotification({components: [
        {title: 'GPU', level: Confidence.HIGH, summary: 'Throttled', detail: 'thermal'},
        {title: 'CPU', level: Confidence.CONFIRMED, summary: '99°C', detail: '2 of 4 cores'},
    ]}).body;
    assert.equal(body, 'CPU: 2 of 4 cores');
});

test('the temperature can be left out of the panel', () => {
    const snapshot = {temperatureC: 95, throttlingCount: 2, components: [{}]};
    assert.equal(panelLabel(snapshot, false), '');
    assert.equal(panelLabel(snapshot, true), '95°C (2)');
});
