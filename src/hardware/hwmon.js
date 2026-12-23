// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// What every hwmon-backed adapter needs: finding a device by its `name`, its
// labelled temperature channels, and millidegrees as degrees. See
// `Documentation/hwmon/sysfs-interface`.

const HWMON_ROOT = '/sys/class/hwmon';

/**
 * Every hwmon device with this driver name. There can be several, and the number
 * in `hwmonN` is only allocation order.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} name  The driver's `name` attribute, e.g. 'coretemp'.
 * @returns {Promise<string[]>} Device directory paths.
 */
export async function devicesNamed(sysfs, name) {
    const devices = (await sysfs.list(HWMON_ROOT)).map(entry => `${HWMON_ROOT}/${entry}`);
    const names = await Promise.all(devices.map(device => sysfs.readText(`${device}/name`)));
    return devices.filter((_, i) => names[i] === name);
}

/**
 * The labelled temperature channels of one device, each as the prefix its
 * attributes share, such as `…/hwmon2/temp1`: `_input` only means something
 * beside its own `_crit`.
 *
 * Only `tempN`: amdgpu also has a `freq1_label`, with a readable `freq1_input`.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} device
 * @returns {Promise<{label: string|null, channel: string}[]>}
 */
export async function temperatureChannels(sysfs, device) {
    const labels = (await sysfs.list(device)).filter(file => /^temp\d+_label$/.test(file));
    return Promise.all(labels.map(async file => ({
        label: await sysfs.readText(`${device}/${file}`),
        channel: `${device}/${file.slice(0, -'_label'.length)}`,
    })));
}

/**
 * A hwmon temperature in whole degrees, rounded: 94999 is 95 °C.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string} path
 * @returns {Promise<number|null>}
 */
export async function degreesAt(sysfs, path) {
    const millidegrees = await sysfs.readInt(path);
    return millidegrees !== null ? Math.round(millidegrees / 1000) : null;
}
