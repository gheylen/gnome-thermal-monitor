// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Intel HD / Iris / UHD GPU adapter (i915 kernel driver).
//
// i915 hangs its sysfs off the DRM primary node, not off the PCI device:
// `intel_gt_sysfs.c:gt_get_parent_obj()` returns
// `&gt->i915->drm.primary->kdev->kobj`, i.e. /sys/class/drm/cardN/. That is the
// difference from xe, which attaches `tile%d` straight to the PCI device
// (`xe_tile_sysfs.c`). Building i915's paths the way xe's are built finds
// nothing at all, on any machine.
//
// Two layouts, and they differ in more than their location:
//
//   Per-GT   /sys/class/drm/cardN/gt/gtM/rps_{act,cur,max,RP0}_freq_mhz
//            plus throttle_reason_{status,prochot,thermal,…} on Gen11+.
//            `intel_gt_sysfs_pm.c` builds these with `__ATTR(rps_##_name, …)`
//            and registers the reason files only for a real GT object.
//   Legacy   /sys/class/drm/cardN/gt_{act,cur,max,RP0}_freq_mhz
//            The same values under the device itself, from
//            `__ATTR(gt_##_name, …)`. No throttle reasons.
//
// Note the capitalised RP0 in both spellings, and `rps_` rather than a bare
// name in the per-GT one.

import {assessGpu} from '../domain/gpu.js';
import {firstThermalReason} from './gpu-reasons.js';

const DRM_ROOT = '/sys/class/drm';
const DRIVER = 'i915';

/**
 * The frequency attribute names differ between the two layouts, and `RP0` is
 * capitalised in both.
 *
 * @param {{freqDir: string, perGt: boolean}} gt
 * @param {'act'|'cur'|'max'|'RP0'} name
 * @returns {string}
 */
const frequencyPath = ({freqDir, perGt}, name) =>
    `${freqDir}/${perGt ? 'rps' : 'gt'}_${name}_freq_mhz`;

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @returns {Promise<{label: string, freqDir: string, perGt: boolean}[]>}
 */
async function findGts(sysfs) {
    const gts = [];
    for (const entry of await sysfs.list(DRM_ROOT)) {
        // /sys/class/drm also holds connector nodes like card0-eDP-1.
        if (!/^card\d+$/.test(entry)) continue;
        const card = `${DRM_ROOT}/${entry}`;
        if (await sysfs.driverOf(`${card}/device`) !== DRIVER) continue;

        const before = gts.length;
        for (const gt of (await sysfs.list(`${card}/gt`)).filter(name => /^gt\d+$/.test(name))) {
            const candidate = {label: gt, freqDir: `${card}/gt/${gt}`, perGt: true};
            // A ceiling that reads as nothing would give a row that says "No
            // data" for ever, and hide the warning that no GPU was found.
            if (await sysfs.readInt(frequencyPath(candidate, 'RP0')) > 0) gts.push(candidate);
        }

        // Only fall back to the legacy layout for a card that offered no GTs.
        const legacy = {label: 'GT', freqDir: card, perGt: false};
        if (gts.length === before && await sysfs.readInt(frequencyPath(legacy, 'RP0')) > 0)
            gts.push(legacy);
    }
    return gts;
}

/**
 * Read one GT without waking a suspended GPU. From `intel_rps.c`:
 *
 * `act_freq_mhz` uses `with_intel_runtime_pm_if_in_use`: 0 when suspended, and no
 * resume. `cur`, `max` and `RP0` are software fields, or `_if_in_use` again.
 * `throttle_*` goes through `rps_read_mmio()`, which does resume.
 *
 * So `act` is read first, and the reasons only when it is not 0. xe has no such
 * attribute; see `gpu-xe.js`.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {{freqDir: string, perGt: boolean}} gt
 * @returns {Promise<import('../domain/gpu.js').GpuReading>}
 */
async function read(sysfs, gt) {
    const frequency = name => sysfs.readInt(frequencyPath(gt, name));
    const throttleReason = async name =>
        gt.perGt ? sysfs.readInt(`${gt.freqDir}/throttle_reason_${name}`) : null;

    // 0 when the device is suspended, and from Gen 12 also when the engines are parked.
    const actualMhz = await frequency('act');
    const idle = actualMhz === 0;

    // `GT0_PERF_LIMIT_REASONS_MASK` covers the bits the reason files each pick
    // from, so a status of 0 answers them all without reading each one.
    const status = idle ? null : await throttleReason('status');
    const reason = async name => idle || status === 0 ? null : throttleReason(name);

    const [requestedMhz, maxMhz, rp0Mhz, thermalReason, prochot] = await Promise.all([
        frequency('cur'), frequency('max'), frequency('RP0'),
        firstThermalReason(reason), reason('prochot'),
    ]);

    return {
        currentMhz: actualMhz ?? requestedMhz,
        maxMhz,
        rp0Mhz,
        idle,
        // The legacy layout and GPUs before Gen11 publish none of these.
        throttled: status,
        thermalReason,
        prochot,
    };
}

/** @type {import('../domain/discovery.js').Driver} */
export default {
    name: 'Intel i915 GPU',
    category: 'gpu',

    async discover(sysfs) {
        return (await findGts(sysfs)).map((gt, index) => ({
            id: `gpu:i915:${index}`,
            title: `GPU — ${gt.label}`,
            read: () => read(sysfs, gt),
            assess: assessGpu,
        }));
    },
};
