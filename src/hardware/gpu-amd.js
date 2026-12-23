// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// AMD GPU adapter (amdgpu) — EXPERIMENTAL, not yet validated on hardware.
//
// `amdgpu_pm.c` registers one hwmon device per card, named after the driver, and
// documents its temperature interface in as many words:
//
//   temp[1-3]_input      on-die temperature, millidegrees
//   temp[1-3]_label      "edge", "junction", "mem" — `temp_label[]` in that file
//   temp[1-3]_crit       "temperature critical max value"
//   temp[1-3]_emergency  "temperature emergency max value (asic shutdown)"
//   freq1_input          the gfx/compute clock, in hertz
//
// Only channel 1 exists on pre-SOC15 parts; junction and memory arrive with the
// SOC15 dGPUs.  Each channel carries its own `_crit`, except on APUs, so this adapter hands the
// rule a sensor per channel and lets it measure each against its own trip point,
// exactly as the Intel CPU adapter does with `coretemp`'s cores.
//
// `_emergency` is deliberately not read.  It is the temperature at which the
// ASIC shuts itself down, which is a different event from throttling and would
// be a second trip point in a popup that has room for one.
//
// What is missing, and why this backend cannot reach CONFIRMED: amdgpu publishes
// no per-reason throttle flags as text.  Its throttle status is a field inside
// `gpu_metrics`, a versioned binary struct whose layout moves with the firmware.
// See `src/domain/gpu-temperature.js`.

import {assessGpuTemperature} from '../domain/gpu-temperature.js';
import {degreesAt, devicesNamed, temperatureChannels} from './hwmon.js';
import {isSuspended} from './runtime-pm.js';

const DRIVER = 'amdgpu';

/** Hertz, as `amdgpu_hwmon_show_sclk` emits it (`sclk * 10 * 1000`). */
const HZ_PER_MHZ = 1_000_000;

/**
 * The channels this card has a sensor behind.
 *
 * Judged by the file being there and not by reading it: a suspended card refuses
 * the read, and must not go missing for the session because it was asleep when
 * the extension started.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} device
 * @returns {{label: string|null, channel: string}[]}
 */
function findChannels(sysfs, device) {
    const files = new Set(sysfs.list(device).map(file => `${device}/${file}`));
    return temperatureChannels(sysfs, device)
        .filter(({channel}) => files.has(`${channel}_input`));
}

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {{device: string, channels: {label: string|null, channel: string}[]}} card
 * @returns {import('../domain/gpu-temperature.js').GpuTemperatureReading}
 */
function read(sysfs, {device, channels}) {
    // Reading a temperature resumes the card before Linux 6.13 and fails after.
    if (isSuspended(sysfs, `${device}/device`))
        return {idle: true, sensors: [], currentMhz: null};

    const hertz = sysfs.readInt(`${device}/freq1_input`);

    return {
        idle: false,
        sensors: channels.map(({label, channel}) => ({
            label,
            tempC: degreesAt(sysfs, `${channel}_input`),
            throttlePointC: degreesAt(sysfs, `${channel}_crit`),
            targetC: null, // amdgpu publishes no equivalent of ttarget.
        })),
        // Rounded rather than truncated, for the reason `degreesAt` is: a clock
        // reported one unit low is a clock that never quite reaches its own
        // maximum. `null > 0` is false, so an absent attribute stays absent.
        currentMhz: hertz > 0 ? Math.round(hertz / HZ_PER_MHZ) : null,
    };
}

/** @type {import('../domain/discovery.js').Driver} */
export default {
    name: 'AMD GPU',
    category: 'gpu',

    discover(sysfs) {
        const cards = [];
        for (const device of devicesNamed(sysfs, DRIVER)) {
            const channels = findChannels(sysfs, device);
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
