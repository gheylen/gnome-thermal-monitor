// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// AMD GPU adapter (amdgpu) — EXPERIMENTAL, not yet validated on hardware.
//
// `amdgpu_pm.c` registers one hwmon device per card, with up to three labelled
// channels: edge, junction and mem. Each has its own `_crit`, except on most
// APUs. `_emergency` is not read: there the card shuts down, which is not
// throttling. Before Vega there is only edge, and its `_crit` is that shutdown point
// (`smu7_get_thermal_temperature_range()`), so it is not called a throttle point.
//
// `gpu_metrics` adds the limits that hold the card back. They are shown as HIGH and
// not as CONFIRMED until someone has compared them with a card that throttles.

import {assessGpuTemperature} from '../domain/gpu-temperature.js';
import {degreesAt, devicesNamed, temperatureChannels} from './hwmon.js';
import {isSuspended} from './runtime-pm.js';

const DRIVER = 'amdgpu';

/** Hertz, as `amdgpu_hwmon_show_sclk` emits it (`sclk * 10 * 1000`). */
const HZ_PER_MHZ = 1_000_000;

/**
 * Where `indep_throttle_status` starts in each version of `gpu_metrics` that has it,
 * from `kgd_pp_interface.h`: 1.3 on RDNA cards, 2.x on some APUs. Other versions
 * leave it out, and cards before Vega publish no table.
 */
const THROTTLE_STATUS_AT = Object.freeze({'1.3': 112, '2.2': 120, '2.3': 120, '2.4': 120});

/**
 * The thermal bits of that field, `SMU_THROTTLER_TEMP_*_BIT` and `VRHOT*` in
 * `amdgpu_smu.h`, counted from bit 32. Power and current limits are not heat, and
 * PROCHOT need not be.
 *
 * Bit 36, the hotspot, is left out: RDNA3 cards set it at idle (drm/amd issue 3251).
 * The junction sensor covers it.
 */
const THERMAL_LIMITS = Object.freeze([
    {label: 'memory', mask: 1 << 2},
    {label: 'voltage regulator', mask: 0b1111 << 6 | 0b11 << 12},
    {label: 'liquid cooling', mask: 0b11 << 10},
    {label: 'SoC', mask: 1 << 5},
    // `THM_CORE` on an APU: its processor cores, which share its limits.
    {label: 'CPU cores', mask: 1 << 1},
    {label: 'GPU', mask: 0b1001},
]);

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
 * @param {Uint8Array|null} metrics  Contents of `gpu_metrics`.
 * @returns {string|null} The thermal limit in force, or null for none or unknown.
 */
function thermalLimitIn(metrics) {
    if (metrics === null || metrics.length < 4) return null;
    const table = new DataView(metrics.buffer, metrics.byteOffset, metrics.length);
    const offset = THROTTLE_STATUS_AT[`${table.getUint8(2)}.${table.getUint8(3)}`];
    if (offset === undefined || metrics.length < offset + 8) return null;

    const status = table.getUint32(offset + 4, true);
    // The driver fills the table with ones and then writes what the card supports.
    if (status === 0xffffffff) return null;
    return THERMAL_LIMITS.find(({mask}) => (status & mask) !== 0)?.label ?? null;
}

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {{device: string, channels: {label: string|null, channel: string}[]}} card
 * @returns {Promise<import('../domain/gpu-temperature.js').GpuTemperatureReading>}
 */
async function read(sysfs, {device, channels}) {
    // Reading a temperature resumes the card before Linux 6.13 and fails after.
    if (await isSuspended(sysfs, `${device}/device`))
        return {idle: true, sensors: [], currentMhz: null, thermalLimit: null};

    const [hertz, metrics, sensors] = await Promise.all([
        sysfs.readInt(`${device}/freq1_input`),
        sysfs.readBytes(`${device}/device/gpu_metrics`),
        Promise.all(channels.map(async ({label, channel}) => ({
            label,
            tempC: await degreesAt(sysfs, `${channel}_input`),
            throttlePointC: await degreesAt(sysfs, `${channel}_crit`),
            targetC: null, // amdgpu publishes no equivalent of it.
            ...channels.length === 1 && {limit: 'critical point'},
        }))),
    ]);

    return {
        idle: false,
        sensors,
        thermalLimit: thermalLimitIn(metrics),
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
