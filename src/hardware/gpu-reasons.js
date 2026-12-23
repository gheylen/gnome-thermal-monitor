// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Which of a GPU's throttle-reason flags count, and what to call them.
//
// i915 (`intel_gt_sysfs_pm.c`) and xe (`xe_gt_throttle.c`) publish the same
// booleans under different prefixes: "the GT frequency may be throttled by
// hardware/firmware for various reasons". Which exist depends on the platform, so
// all are tried and an absent one reads as null.
//
// `vr_tdc`, `pl1`, `pl2`, `pl4`, `psys_*` and `iccmax` are left out: they are
// current and power limits, which a GPU meets in normal use.
//
// Each flag is its own register read, so the set is not a coherent snapshot.  At
// worst a limit that clears during a poll is named one poll late or missed.

/**
 * The attribute name is the suffix both drivers share; the label completes "slowed
 * down by".
 *
 * @type {readonly {attribute: string, label: string}[]}
 */
export const THROTTLE_REASONS = Object.freeze([
    {attribute: 'thermal', label: 'heat'},
    // Running Average Thermal Limit: a sustained budget rather than an instant
    // trip. Published beside `thermal`; Crescent Island has neither.
    {attribute: 'ratl', label: 'heat (running average limit)'},
    {attribute: 'vr_thermalert', label: 'voltage regulator heat'},
    // Crescent Island's set. Absent — and so null — on every consumer part.
    {attribute: 'soc_thermal', label: 'SoC heat'},
    {attribute: 'soc_avg_thermal', label: 'SoC heat (average)'},
    {attribute: 'mem_thermal', label: 'memory heat'},
    {attribute: 'vr_thermal', label: 'voltage regulator heat'},
    // Asserted from outside the chip, and not always for heat, so named last. The
    // same bit of `MSR_GRAPHICS_PERF_LIMIT_REASONS` in Intel's manual: "due to
    // assertion of external PROCHOT".
    {attribute: 'prochot', label: 'an external signal (PROCHOT)'},
]);

/**
 * The first of those that this GT reports as asserted.
 *
 * @param {(attribute: string) => Promise<number|null>} read
 *   Reads one reason attribute by its shared suffix, returning `null` where the
 *   platform does not publish it.
 * @returns {Promise<string|null>} The label to report, or null if none is asserted.
 */
export async function firstThrottleReason(read) {
    const values = await Promise.all(THROTTLE_REASONS.map(({attribute}) => read(attribute)));
    return THROTTLE_REASONS[values.indexOf(1)]?.label ?? null;
}
