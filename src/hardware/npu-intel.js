// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Intel NPU adapter (intel_vpu) — Core Ultra / Meteor Lake and later.
//
// Identified by the `npu_*` attributes under /sys/class/accel/accel*/device/.
// `npu_current_frequency_mhz` needs Linux 6.15, although the driver is older. It
// reads 0 while the device is suspended and does not wake it.
//
// `freq/set_max_freq` is the ceiling somebody configured. `ivpu_sysfs.c`
// publishes it from `IVPU_HW_IP_50XX` on, so Meteor Lake and Lunar Lake have
// none.
//
// `npu_busy_time_us` takes the driver's job submission lock, and its
// documentation recommends reading it no more than once a second. That is why the
// update interval cannot go below 1 second.

import {assessNpu} from '../domain/npu.js';

const ACCEL_ROOT = '/sys/class/accel';
const CURRENT_FREQ = 'npu_current_frequency_mhz';

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @returns {string|null} The accel device directory, or null if no NPU is present.
 */
function findDevice(sysfs) {
    for (const accel of sysfs.list(ACCEL_ROOT)) {
        const devicePath = `${ACCEL_ROOT}/${accel}/device`;
        if (sysfs.readText(`${devicePath}/${CURRENT_FREQ}`) !== null) return devicePath;
    }
    return null;
}

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} devicePath
 * @returns {import('../domain/npu.js').NpuReading}
 */
function read(sysfs, devicePath) {
    const hardwareMaxMhz = sysfs.readInt(`${devicePath}/npu_max_frequency_mhz`);
    const configuredMaxMhz = sysfs.readInt(`${devicePath}/freq/set_max_freq`);

    return {
        currentMhz: sysfs.readInt(`${devicePath}/${CURRENT_FREQ}`),
        // `null > 0` is false, so an absent attribute falls through to the
        // hardware's.
        maxMhz: configuredMaxMhz > 0 ? configuredMaxMhz : hardwareMaxMhz,
        hardwareMaxMhz,
        busyUs: sysfs.readInt(`${devicePath}/npu_busy_time_us`),
    };
}

/** @type {import('../domain/discovery.js').Driver} */
export default {
    name: 'Intel NPU',
    category: 'npu',

    discover(sysfs) {
        const devicePath = findDevice(sysfs);
        if (devicePath === null) return [];

        return [{
            id: 'npu:intel',
            title: 'NPU',
            read: () => read(sysfs, devicePath),
            assess: assessNpu,
        }];
    },
};
