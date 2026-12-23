// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Whether a device is asleep, asked without waking it.
//
// Reading most GPU attributes resumes a suspended device, or fails until it is
// awake.  `power/runtime_status` belongs to the driver model, not to the driver:
// `runtime_status_show()` formats a field and returns.

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} device  Device directory.
 * @returns {Promise<boolean>} false where the kernel does not say.
 */
export const isSuspended = async (sysfs, device) =>
    ['suspended', 'suspending'].includes(await sysfs.readText(`${device}/power/runtime_status`));
