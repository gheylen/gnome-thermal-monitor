// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {discoverComponents} from '../../src/domain/discovery.js';
import {fakeSysfs} from '../helpers/fake-sysfs.js';

const SYSFS = fakeSysfs();
const component = id => ({id, title: id, read: () => null, assess: () => null});
const driver = (name, category, components) => ({name, category, discover: () => components});

test('components from every driver that found hardware are collected in order', async () => {
    const {components} = await discoverComponents([
        driver('A', 'cpu', [component('cpu:a')]),
        driver('B', 'gpu', [component('gpu:b:0'), component('gpu:b:1')]),
    ], SYSFS);
    assert.deepEqual(components.map(c => c.id), ['cpu:a', 'gpu:b:0', 'gpu:b:1']);
});

test('the sysfs port is handed to each driver', async () => {
    let received = null;
    await discoverComponents([{name: 'A', category: 'cpu', discover: sysfs => { received = sysfs; return []; }}],
        SYSFS);
    assert.equal(received, SYSFS);
});

test('categories where nothing was found are reported', async () => {
    const {missingCategories} = await discoverComponents([
        driver('A', 'cpu', [component('cpu:a')]),
        driver('B', 'gpu', []),
        driver('C', 'npu', []),
    ], SYSFS);
    assert.deepEqual(missingCategories, ['gpu', 'npu']);
});

test('a category is only missing when every driver in it came up empty', async () => {
    const {missingCategories} = await discoverComponents([
        driver('xe', 'gpu', []),
        driver('i915', 'gpu', [component('gpu:i915:0')]),
    ], SYSFS);
    assert.deepEqual(missingCategories, []);
});

test('a driver that fails is skipped, and the rest still run', async () => {
    const warnings = [];
    const {components} = await discoverComponents([
        {name: 'Exploding', category: 'cpu', discover() { throw new Error('bad sysfs'); }},
        {name: 'Rejecting', category: 'cpu', discover: async () => { throw new Error('later'); }},
        driver('Fine', 'npu', [component('npu:x')]),
    ], SYSFS, message => warnings.push(message));

    assert.deepEqual(components.map(c => c.id), ['npu:x']);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /Exploding.*bad sysfs/);
    assert.match(warnings[1], /Rejecting.*later/);
});

test('a duplicate component id is refused, keeping the first claimant', async () => {
    // Two drivers sharing an id would silently share a popup section and a
    // previous-reading slot, corrupting both.
    const warnings = [];
    const {components} = await discoverComponents([
        driver('First', 'cpu', [{...component('cpu'), title: 'First CPU'}]),
        driver('Second', 'cpu', [{...component('cpu'), title: 'Second CPU'}]),
    ], SYSFS, message => warnings.push(message));

    assert.deepEqual(components.map(c => c.title), ['First CPU']);
    assert.match(warnings[0], /"cpu" is used twice/);
});

test('duplicate ids within a single driver are refused too', async () => {
    const warnings = [];
    const {components} = await discoverComponents(
        [driver('Sloppy', 'gpu', [component('gt'), component('gt')])],
        SYSFS, message => warnings.push(message));
    assert.equal(components.length, 1);
    assert.equal(warnings.length, 1);
});

test('an empty registry yields nothing and complains about nothing', async () => {
    assert.deepEqual(await discoverComponents([], SYSFS), {components: [], missingCategories: []});
});

test('components of different drivers that share a title are numbered', async () => {
    const titled = (id, title) => ({...component(id), title});
    const {components} = await discoverComponents([
        driver('A', 'gpu', [titled('gpu:a:0', 'GPU — Render'), titled('gpu:a:1', 'GPU — Media')]),
        driver('B', 'gpu', [titled('gpu:b:0', 'GPU — Render')]),
    ], fakeSysfs());
    assert.deepEqual(components.map(({title}) => title),
        ['GPU — Render (1)', 'GPU — Media', 'GPU — Render (2)']);
});
