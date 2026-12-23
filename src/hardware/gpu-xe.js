// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Intel Arc / Xe GPU adapter (xe kernel driver).
//
// One component per GT (graphics tile).  Lunar Lake and Meteor Lake expose two:
// a render engine (`gt0-rc`) and a media/codec engine (`gt1-mc`).

import {assessGpu} from '../domain/gpu.js';
import {firstThermalReason} from './gpu-reasons.js';
import {isSuspended} from './runtime-pm.js';

const PCI_ROOT = '/sys/bus/pci/devices';
const DRIVER = 'xe';

/**
 * `gtidle/name` is the engine role, e.g. `gt0-rc` (render/compute) or
 * `gt1-mc` (media/codec).  Fall back to the directory name if it is absent.
 *
 * @param {string|null} roleName
 * @param {string} gt
 * @returns {string}
 */
function labelFor(roleName, gt) {
    if (roleName === null) return gt;
    if (roleName.includes('-mc')) return 'Media/Codec';
    if (roleName.includes('-rc')) return 'Render';
    return roleName;
}

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @returns {Promise<{label: string, devicePath: string, freqDir: string,
 *            idlePath: string, throttleDir: string}[]>}
 */
async function findGts(sysfs) {
    const gts = [];
    for (const device of await sysfs.list(PCI_ROOT)) {
        const devicePath = `${PCI_ROOT}/${device}`;
        if (await sysfs.driverOf(devicePath) !== DRIVER) continue;

        for (const tile of (await sysfs.list(devicePath)).filter(name => /^tile\d+$/.test(name))) {
            const tilePath = `${devicePath}/${tile}`;
            for (const gt of (await sysfs.list(tilePath)).filter(name => /^gt\d+$/.test(name))) {
                const gtPath = `${tilePath}/${gt}`;
                const freqDir = `${gtPath}/freq0`;
                // A ceiling that reads as nothing would give a row that says "No
                // data" for ever, and hide the warning that no GPU was found.
                if (!(await sysfs.readInt(`${freqDir}/rp0_freq`) > 0)) continue;
                gts.push({
                    label: labelFor(await sysfs.readText(`${gtPath}/gtidle/name`), gt),
                    devicePath,
                    freqDir,
                    idlePath: `${gtPath}/gtidle/idle_status`,
                    throttleDir: `${freqDir}/throttle`,
                });
            }
        }
    }
    return gts;
}

/**
 * Read one GT without waking the GPU that owns it.
 *
 * `act_freq`, `cur_freq`, `max_freq` and `gtidle/idle_status` all take
 * `guard(xe_pm_runtime)`, which resumes a suspended device; only `rp0_freq` and
 * `rpn_freq` do not. So the PM core is asked first, and a suspended GPU is
 * answered without touching a guarded attribute.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {{devicePath: string, freqDir: string, idlePath: string, throttleDir: string}} gt
 * @returns {Promise<import('../domain/gpu.js').GpuReading>}
 */
async function read(sysfs, {devicePath, freqDir, idlePath, throttleDir}) {
    const frequency = name => sysfs.readInt(`${freqDir}/${name}_freq`);

    if (await isSuspended(sysfs, devicePath))
        return {
            currentMhz: 0,
            maxMhz: null,
            rp0Mhz: await frequency('rp0'), // guard-free; safe on a suspended device
            idle: true,
            throttled: null,
            thermalReason: null,
            prochot: null,
        };

    // `xe_gt_idle.c` renders "gt-c0" or "gt-c6", and C6 means parked.
    const [idleStatus, actualMhz] =
        await Promise.all([sysfs.readText(idlePath), frequency('act')]);
    const idle = actualMhz === 0 || (idleStatus ?? '').toLowerCase().includes('c6');

    const throttleAttribute = async name =>
        idle ? null : sysfs.readInt(`${throttleDir}/${name}`);

    // `status` is the OR of every reason, from the same register:
    // `THROTTLE_ATTR_RO(status, U32_MAX)`. A status of 0 answers them all without
    // reading each one.
    const status = await throttleAttribute('status');
    const reason = async name => status === 0 ? null : throttleAttribute(`reason_${name}`);

    const [requestedMhz, maxMhz, rp0Mhz, thermalReason, prochot] = await Promise.all([
        frequency('cur'), frequency('max'), frequency('rp0'),
        firstThermalReason(reason), reason('prochot'),
    ]);

    return {
        // They differ exactly when a GPU is held back.
        currentMhz: actualMhz ?? requestedMhz,
        maxMhz,
        rp0Mhz,
        idle,
        throttled: status,
        thermalReason,
        prochot,
    };
}

/** @type {import('../domain/discovery.js').Driver} */
export default {
    name: 'Intel Xe GPU',
    category: 'gpu',

    async discover(sysfs) {
        return (await findGts(sysfs)).map((gt, index) => ({
            id: `gpu:xe:${index}`,
            title: `GPU — ${gt.label}`,
            read: () => read(sysfs, gt),
            assess: assessGpu,
        }));
    },
};
