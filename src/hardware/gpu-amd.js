// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// AMD GPU adapter (amdgpu) — EXPERIMENTAL, not yet validated on hardware.
//
// `amdgpu_pm.c` registers one hwmon device per card, with up to three labelled
// channels: edge, junction and mem. Each has its own `_crit`, except on most
// APUs. `_emergency` is not read: there the card shuts down, which is not
// throttling.
//
// CONFIRMED is out of reach: the throttle status is a field in `gpu_metrics`, a
// binary struct whose layout changes with its version.

import {assessGpuTemperature} from '../domain/gpu-temperature.js';
import {degreesAt, devicesNamed, temperatureChannels} from './hwmon.js';
import {isSuspended} from './runtime-pm.js';

const DRIVER = 'amdgpu';

/** Hertz, as `amdgpu_hwmon_show_sclk` emits it (`sclk * 10 * 1000`). */
const HZ_PER_MHZ = 1_000_000;

/**
 * The channels this card has a sensor behind, judged by the file existing. A
 * suspended card can refuse the read, and must not go missing because it was
 * asleep when the extension started.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} device
 * @returns {Promise<{label: string|null, channel: string}[]>}
 */
async function findChannels(sysfs, device) {
    const files = new Set((await sysfs.list(device)).map(file => `${device}/${file}`));
    return (await temperatureChannels(sysfs, device))
        .filter(({channel}) => files.has(`${channel}_input`));
}

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {{device: string, channels: {label: string|null, channel: string}[]}} card
 * @returns {Promise<import('../domain/gpu-temperature.js').GpuTemperatureReading>}
 */
async function read(sysfs, {device, channels}) {
    // Reading a temperature resumes the card before Linux 6.13 and fails after.
    if (await isSuspended(sysfs, `${device}/device`))
        return {idle: true, sensors: [], currentMhz: null};

    const hertz = await sysfs.readInt(`${device}/freq1_input`);

    return {
        idle: false,
        sensors: await Promise.all(channels.map(async ({label, channel}) => ({
            label,
            tempC: await degreesAt(sysfs, `${channel}_input`),
            throttlePointC: await degreesAt(sysfs, `${channel}_crit`),
            targetC: null, // amdgpu publishes no equivalent of ttarget.
        }))),
        // `null > 0` is false, so an absent attribute stays absent.
        currentMhz: hertz > 0 ? Math.round(hertz / HZ_PER_MHZ) : null,
    };
}

/** @type {import('../domain/discovery.js').Driver} */
export default {
    name: 'AMD GPU',
    category: 'gpu',

    async discover(sysfs) {
        const cards = [];
        for (const device of await devicesNamed(sysfs, DRIVER)) {
            const channels = await findChannels(sysfs, device);
            if (channels.length > 0) cards.push({device, channels});
        }

        return cards.map((card, index) => ({
            id: `gpu:amdgpu:${index}`,
            title: 'GPU — AMD',
            read: () => read(sysfs, card),
            assess: assessGpuTemperature,
        }));
    },
};
