// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {isSuspended} from '../../src/hardware/runtime-pm.js';
import {fakeSysfs} from '../helpers/fake-sysfs.js';

test('a device is asleep only when the kernel says so', async () => {
    const states = {suspended: true, suspending: true, active: false, resuming: false,
        unsupported: false};
    for (const [status, expected] of Object.entries(states))
        assert.equal(await isSuspended(
            fakeSysfs({files: {'/dev0/power/runtime_status': status}}), '/dev0'), expected, status);
    assert.equal(await isSuspended(fakeSysfs(), '/dev0'), false);
});
