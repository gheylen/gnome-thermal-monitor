// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Intel CPU adapter (coretemp / thermal_throttle).
//
// Two sources, either of which is enough to be useful:
//
//   thermal_throttle/*_throttle_count, core_throttle_total_time_ms
//     Per logical CPU, though the events belong to the core or the package; see
//     src/domain/cpu.js for what each one means.
//   coretemp's hwmon channels, "Package id N" and "Core N"
//     `_crit` is TjMax, where the thermal control circuit engages.  `_max` is
//     ttarget, which the platform tries to stay below; absent on some parts.
//     Without coretemp, the x86_pkg_temp thermal zone gives a temperature alone.
//   tcc_offset_degree_celsius
//     How far below TjMax the firmware or a tool made the circuit engage. coretemp
//     does not subtract it: `_input` and `_crit` both count from the default TjMax.
//
// The package temperature is offered to the Monitor as the shared `packageTempC`.

import {assessCpu} from '../domain/cpu.js';
import {hottestSensor, tightestSensor} from '../domain/temperature.js';
import {degreesAt, devicesNamed, temperatureChannels} from './hwmon.js';

const CPU_ROOT = '/sys/devices/system/cpu';
const THERMAL_ROOT = '/sys/class/thermal';
// Documentation/driver-api/thermal/intel_dptf.rst gives this fixed address.
const TCC_OFFSET = '/sys/bus/pci/devices/0000:00:04.0/tcc_offset_degree_celsius';

const THROTTLE_COUNT = 'core_throttle_count';
const THROTTLE_TOTAL_MS = 'core_throttle_total_time_ms';
// Present alongside the core counters on every CPU with X86_FEATURE_PTS, which
// is every Intel part this extension targets. Absent otherwise; reads as null.
const PACKAGE_THROTTLE_COUNT = 'package_throttle_count';
const PACKAGE_LABEL = /^Package id \d+$/;
// `create_core_attrs()` labels a core channel "Core N", where N is the core id.
const CORE_LABEL = /^Core \d+$/;

/**
 * The counter directories, grouped by physical core. sysfs has one per logical
 * CPU, but the event belongs to the core, so counting directories would report
 * one throttling core of an SMT part as two.
 *
 * Every sibling is kept: the counters are per logical CPU, and one chosen to
 * stand for the core could be taken offline.
 *
 * Runs once, at enable(), because the rule compares each poll with the one before
 * it and needs the list to stay the same.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @returns {string[][]} One group of sibling directories per physical core.
 */
function findCoreThrottleGroups(sysfs) {
    const cpus = [];
    for (const entry of sysfs.list(CPU_ROOT)) {
        if (!/^cpu\d+$/.test(entry)) continue;
        const cpu = `${CPU_ROOT}/${entry}`;
        const dir = `${cpu}/thermal_throttle`;
        if (sysfs.readText(`${dir}/${THROTTLE_COUNT}`) === null) continue;

        // Both siblings of a core print the same list, so the text is the key.
        // `core_id` and the like will not do: the ABI calls them platform-
        // dependent.
        //
        // `thread_siblings_list` is the name used before Linux 5.3.
        cpus.push({
            dir,
            key: sysfs.readText(`${cpu}/topology/core_cpus_list`)
                ?? sysfs.readText(`${cpu}/topology/thread_siblings_list`),
        });
    }

    // A partial grouping would count cores and threads in one list.
    if (cpus.some(cpu => cpu.key === null))
        return cpus.map(cpu => [cpu.dir]);

    const byCore = new Map();
    for (const {dir, key} of cpus) {
        if (!byCore.has(key)) byCore.set(key, []);
        byCore.get(key).push(dir);
    }
    return [...byCore.values()];
}

/**
 * coretemp's channels, over every socket.
 *
 * Each is a prefix such as `…/hwmon2/temp1`, because its attributes only mean
 * something together: `coretemp.c` computes `_input` as `tjmax - digital_readout`
 * and publishes the same tjmax as `_crit`, so the distance between them is the
 * hardware's own count of degrees left, even where the kernel guessed TjMax.
 *
 * The package channel needs X86_FEATURE_PTS; an older CPU has only its cores.
 * With two sockets there is one device each, both counting cores from zero, so
 * the core labels take the name of their package.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @returns {{packages: {label: string, channel: string}[],
 *            cores: {label: string, channel: string}[]}}
 */
function findCoretempChannels(sysfs) {
    const devices = devicesNamed(sysfs, 'coretemp').map(device => {
        const channels = temperatureChannels(sysfs, device);
        const matching = pattern => channels.filter(({label}) => pattern.test(label ?? ''));
        return {packages: matching(PACKAGE_LABEL), cores: matching(CORE_LABEL)};
    });
    return {
        packages: devices.flatMap(({packages}) => packages),
        cores: devices.flatMap(({packages, cores}) => devices.length > 1 && packages.length > 0
            ? cores.map(core => ({...core, label: `${packages[0].label} ${core.label}`}))
            : cores),
    };
}

/**
 * Fallback for systems without coretemp: the thermal framework's package zones,
 * one per socket.  Their numbers are platform-specific, so match on `type`.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @returns {string[]} Temperature files.
 */
const findPackageThermalZones = sysfs => sysfs.list(THERMAL_ROOT)
    .filter(entry => /^thermal_zone\d+$/.test(entry))
    .map(entry => `${THERMAL_ROOT}/${entry}`)
    .filter(zone => sysfs.readText(`${zone}/type`) === 'x86_pkg_temp')
    .map(zone => `${zone}/temp`);

/**
 * One temperature channel's three numbers. `create_core_attrs()` builds them from
 * the same `temp_data`, so they describe one sensor. `intel_tcc_get_offset()`: the
 * circuit engages at "Tjmax" - "TCC Offset".
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string|null} label
 * @param {string} channel  Attribute prefix, e.g. `…/hwmon2/temp2`.
 * @param {number} tccOffsetC
 * @returns {{label: string|null, tempC: number|null,
 *            throttlePointC: number|null, targetC: number|null}}
 */
function sensorAt(sysfs, label, channel, tccOffsetC) {
    const tjMaxC = degreesAt(sysfs, `${channel}_crit`);
    return {
        label,
        tempC: degreesAt(sysfs, `${channel}_input`),
        throttlePointC: tjMaxC === null ? null : tjMaxC - tccOffsetC,
        targetC: degreesAt(sysfs, `${channel}_max`),
    };
}

/**
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {{coreGroups: string[][], cpuDirs: string[], zones: string[],
 *          channels: ReturnType<typeof findCoretempChannels>}} hardware
 * @returns {import('../domain/cpu.js').CpuReading}
 */
function read(sysfs, {coreGroups, cpuDirs, zones, channels}) {
    const tccOffsetC = sysfs.readInt(TCC_OFFSET) ?? 0;
    const at = ({label, channel}) => sensorAt(sysfs, label, channel, tccOffsetC);
    const packages = channels.packages.map(at);
    const cores = channels.cores.map(at);
    // The panel has room for one temperature.  With several packages it is the
    // one closest to its limit; without any, the core that is.
    const shown = tightestSensor(packages) ?? packages[0]
        ?? hottestSensor(zones.map(zone => ({tempC: degreesAt(sysfs, zone)})))
        ?? tightestSensor(cores);

    return {
        cores: coreGroups.map(siblings => siblings.map(dir => ({
            episodes: sysfs.readInt(`${dir}/${THROTTLE_COUNT}`),
            totalMs: sysfs.readInt(`${dir}/${THROTTLE_TOTAL_MS}`),
        }))),
        // Copies of one package event, not a signal per core.
        packageEpisodes: cpuDirs.map(dir => sysfs.readInt(`${dir}/${PACKAGE_THROTTLE_COUNT}`)),
        packageTempC: shown?.tempC ?? null,
        throttlePointC: shown?.throttlePointC ?? null,
        targetC: shown?.targetC ?? null,
        coreTemps: cores,
    };
}

/** @type {import('../domain/discovery.js').Driver} */
export default {
    name: 'Intel CPU',
    category: 'cpu',

    discover(sysfs) {
        const coreGroups = findCoreThrottleGroups(sysfs);
        const channels = findCoretempChannels(sysfs);
        // `x86_pkg_temp` gives a temperature and nothing else: its trip points are
        // the programmable thresholds, not TjMax.
        const zones = channels.packages.length === 0 ? findPackageThermalZones(sysfs) : [];
        if (coreGroups.length + channels.packages.length + channels.cores.length
            + zones.length === 0) return [];

        // The package counters are created in the same sysfs group as the core
        // ones.
        const hardware = {
            coreGroups,
            cpuDirs: coreGroups.flat(),
            zones,
            channels,
        };
        return [{
            id: 'cpu:intel',
            title: 'CPU',
            read: () => read(sysfs, hardware),
            assess: assessCpu,
            temperatureC: reading => reading?.packageTempC ?? null,
            throttlePointC: reading => reading?.throttlePointC ?? null,
        }];
    },
};
