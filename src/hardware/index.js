// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The hardware registry: a new backend is one more line in DRIVERS.

import IntelCpu from './cpu-intel.js';
import AmdCpu from './cpu-amd.js';
import IntelXeGpu from './gpu-xe.js';
import IntelI915Gpu from './gpu-i915.js';
import AmdGpu from './gpu-amd.js';
import IntelNpu from './npu-intel.js';

/**
 * In the order of the popup. Several drivers in one category may find hardware: a
 * machine with both an xe and an i915 device shows both.
 *
 * @type {readonly import('../domain/discovery.js').Driver[]}
 */
export const DRIVERS = Object.freeze([
    IntelCpu,
    AmdCpu,
    IntelXeGpu,
    IntelI915Gpu,
    AmdGpu,
    IntelNpu,
]);

/**
 * Logged for each category where no driver found hardware, every time the extension
 * is enabled, which includes unlocking the screen.
 * A category with no entry here is optional and stays silent — the NPU is
 * absent from most machines and should not look like a fault.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CATEGORY_WARNINGS = Object.freeze({
    cpu: 'CPU thermal data unavailable — check that coretemp (Intel) or k10temp (AMD) is loaded',
    gpu: 'No supported GPU found — needs the xe, i915 or amdgpu driver',
});
