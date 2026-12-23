// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Which of a GPU's throttle-reason flags mean heat, and what to call them.
//
// i915 (`intel_gt_sysfs_pm.c`) and xe (`xe_gt_throttle.c`) publish the same
// booleans under different prefixes.  Which exist depends on the platform, so all
// are tried and an absent one reads as null.
//
// `vr_tdc`, `pl1`, `pl2`, `pl4`, `psys_*` and `iccmax` are left out: they are
// current and power limits, not heat.
//
// Each flag is its own register read, so the set is not a coherent snapshot.  At
// worst a limit that clears during a poll is named one poll late or missed.

/**
 * Thermal limits, most specific first. The attribute name is the suffix both
 * drivers share; the label is what the popup says.
 *
 * @type {readonly {attribute: string, label: string}[]}
 */
export const THERMAL_REASONS = Object.freeze([
    {attribute: 'thermal', label: 'thermal'},
    // Running Average Thermal Limit: a sustained budget rather than an instant
    // trip. Published beside `thermal`; Crescent Island has neither.
    {attribute: 'ratl', label: 'thermal (running average limit)'},
    {attribute: 'vr_thermalert', label: 'voltage regulator thermal alert'},
    // Crescent Island's set. Absent — and so null — on every consumer part.
    {attribute: 'soc_thermal', label: 'SoC thermal'},
    {attribute: 'soc_avg_thermal', label: 'SoC thermal (average)'},
    {attribute: 'mem_thermal', label: 'memory thermal'},
    {attribute: 'vr_thermal', label: 'voltage regulator thermal'},
]);

/**
 * The first thermal limit this GT reports as asserted.
 *
 * @param {(attribute: string) => Promise<number|null>} read
 *   Reads one reason attribute by its shared suffix, returning `null` where the
 *   platform does not publish it.
 * @returns {Promise<string|null>} The label to report, or null if none is asserted.
 */
export async function firstThermalReason(read) {
    const values = await Promise.all(THERMAL_REASONS.map(({attribute}) => read(attribute)));
    return THERMAL_REASONS[values.indexOf(1)]?.label ?? null;
}
