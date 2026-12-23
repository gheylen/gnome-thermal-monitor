// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * One poll, as extension.js does it.
 *
 * @param {import('../../src/domain/monitor.js').Monitor} monitor
 * @param {import('../../src/domain/thresholds.js').Thresholds} thresholds
 * @returns {Promise<import('../../src/domain/monitor.js').Snapshot>}
 */
export const poll = async (monitor, thresholds) =>
    monitor.update(await monitor.read(), thresholds);
