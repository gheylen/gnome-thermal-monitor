// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// AMD CPU adapter (k10temp) — EXPERIMENTAL, not yet validated on hardware.
//
// AMD publishes no throttle counter, so this is temperature only and CONFIRMED is
// out of reach.
//
// Tdie is preferred over Tctl: it is shown where Tctl carries an artificial
// offset (`tctl_offset_table`: 20 °C on an 1800X).
//
// `_crit` is the HTC trip point, AMD's equivalent of TjMax.
// `k10temp_is_visible()` hides it on Zen, and shows labels only on Zen, so a CPU
// has one or the other: hence the unlabelled fallback below. `_max` is not a trip
// point but a hard-coded 70 °C.
//
// The `Tccd*` channels never have a `_crit`, so there is nothing to measure them
// against.

import {assessCpu} from '../domain/cpu.js';
import {hottestSensor, tightestSensor} from '../domain/temperature.js';
import {degreesAt, devicesNamed, temperatureChannels} from './hwmon.js';

const PREFERRED_LABELS = ['Tdie', 'Tctl'];

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} device
 * @returns {Promise<string|null>} Channel prefix, e.g. `/sys/class/hwmon/hwmon3/temp1`.
 */
async function findChannel(sysfs, device) {
    const byLabel = new Map();
    let firstChannel = null;
    for (const {label, channel} of await temperatureChannels(sysfs, device)) {
        if (await sysfs.readText(`${channel}_input`) === null) continue;
        firstChannel ??= channel;
        if (label !== null && !byLabel.has(label)) byLabel.set(label, channel);
    }

    // Some k10temp versions ship no labels at all.
    if (firstChannel === null && await sysfs.readText(`${device}/temp1_input`) !== null)
        firstChannel = `${device}/temp1`;

    const preferred = PREFERRED_LABELS.map(label => byLabel.get(label)).find(Boolean);
    return preferred ?? firstChannel;
}

/**
 * With several CPUs, the one closest to its limit speaks for all of them, or else
 * the hottest.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string[]} channels  One per CPU.
 * @returns {Promise<import('../domain/cpu.js').CpuReading>}
 */
async function read(sysfs, channels) {
    const sensors = await Promise.all(channels.map(async channel => ({
        tempC: await degreesAt(sysfs, `${channel}_input`),
        throttlePointC: await degreesAt(sysfs, `${channel}_crit`),
    })));
    const shown = tightestSensor(sensors) ?? hottestSensor(sensors);
    return {
        cores: [],           // No per-core counter exists; see the module comment.
        packageEpisodes: [], // Nor a package one: k10temp publishes no counters.
        packageTempC: shown?.tempC ?? null,
        throttlePointC: shown?.throttlePointC ?? null,
    };
}

/** @type {import('../domain/discovery.js').Driver} */
export default {
    name: 'AMD CPU',
    category: 'cpu',

    async discover(sysfs) {
        const devices = await devicesNamed(sysfs, 'k10temp');
        const channels = (await Promise.all(devices.map(device => findChannel(sysfs, device))))
            .filter(channel => channel !== null);
        if (channels.length === 0) return [];

        return [{
            id: 'cpu:amd',
            title: 'CPU',
            read: () => read(sysfs, channels),
            assess: assessCpu,
            temperatureC: reading => reading?.packageTempC ?? null,
            throttlePointC: reading => reading?.throttlePointC ?? null,
        }];
    },
};
