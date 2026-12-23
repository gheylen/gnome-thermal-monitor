// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The GSettings schema is the enforcing authority for every setting's range,
// and prefs.js repeats those ranges so the spin buttons can honour them. That
// duplication carried a comment saying the two were kept in step and nothing
// that checked it — a drift would have given the user a control that silently
// refused part of its own range.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

import {ASSUMED_THRESHOLDS} from '../src/domain/thresholds.js';

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const schema = read('schemas/org.gnome.shell.extensions.thermal-throttle-monitor.gschema.xml');
const prefs = read('prefs.js');
const metadata = JSON.parse(read('metadata.json'));

const KEYS = [...schema.matchAll(/<key name="([^"]+)" type="(\w)">(.*?)<\/key>/gs)]
    .map(([, name, type, body]) => ({name, type, body}));
const NUMBERS = KEYS.filter(({type}) => type === 'i').map(({name, body}) => ({
    name,
    value: Number(body.match(/<default>(-?\d+)</)[1]),
    min: Number(body.match(/<range min="(-?\d+)"/)?.[1]),
    max: Number(body.match(/<range[^>]*max="(-?\d+)"/)?.[1]),
}));
const number = name => NUMBERS.find(key => key.name === name);

test('every key has a default, a summary and a description', () => {
    assert.equal(KEYS.length, schema.match(/<key /g).length, 'every key is recognised');
    for (const {name, body} of KEYS)
        for (const element of ['default', 'summary', 'description'])
            assert.match(body, new RegExp(`<${element}>[^<]+<`), `${name} has a ${element}`);
});

test('every number is bounded, with its default inside the bounds', () => {
    // prefs.js builds its rows from these, so a missing range is a broken row.
    for (const {name, value, min, max} of NUMBERS)
        assert.ok(min < max && value >= min && value <= max, `${name}: ${value} in ${min}–${max}`);
});

test('the defaults are the temperatures assumed when a CPU publishes none', () => {
    assert.equal(number('temp-warn').value, ASSUMED_THRESHOLDS.warnC);
    assert.equal(number('temp-crit').value, ASSUMED_THRESHOLDS.critC);
    assert.ok(number('temp-warn').value < number('temp-crit').value);
});

test('every key is read by the extension, offered in the preferences and no other is used', () => {
    const names = KEYS.map(({name}) => name).sort();
    const read_ = source => [...new Set(source.matchAll(/'([a-z]+(?:-[a-z]+)+)'/g)
        .map(match => match[1]).filter(name => names.includes(name)))].sort();
    assert.deepEqual(read_(prefs), names);
    assert.deepEqual(read_(read('extension.js')), names);
    const asked = [...read('extension.js').matchAll(/get_(?:int|boolean)\('([^']+)'\)/g)];
    assert.deepEqual(asked.map(match => match[1]).filter(name => !names.includes(name)), []);
});

test('metadata points at the schema that is actually shipped', () => {
    const id = schema.match(/<schema id="([^"]+)"/)[1];
    assert.equal(metadata['settings-schema'], id);
});

test('the extension version is an integer, as extensions.gnome.org requires', () => {
    assert.ok(Number.isInteger(metadata.version), 'version is an integer');
    assert.ok(metadata.version > 0);
});

test('the temperature range spans the hardware it is compared against', () => {
    // TjMax runs to 125 °C in coretemp's own table, and a user on such a part
    // must be able to choose a temperature their CPU can reach.
    const HIGHEST_TJMAX_C = 125;
    for (const name of ['temp-warn', 'temp-crit'])
        assert.ok(number(name).max >= HIGHEST_TJMAX_C,
            `${name} tops out at ${number(name).max}, below TjMax ${HIGHEST_TJMAX_C}`);
});
