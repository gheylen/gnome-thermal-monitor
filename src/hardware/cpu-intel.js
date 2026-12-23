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
//
// The package temperature is offered to the Monitor as the shared `packageTempC`.

import {assessCpu} from '../domain/cpu.js';
import {tightestSensor} from '../domain/temperature.js';
import {degreesAt, devicesNamed, temperatureChannels} from './hwmon.js';

const CPU_ROOT = '/sys/devices/system/cpu';
const THERMAL_ROOT = '/sys/class/thermal';

const THROTTLE_COUNT = 'core_throttle_count';
const THROTTLE_TOTAL_MS = 'core_throttle_total_time_ms';
// Present alongside the core counters on every CPU with X86_FEATURE_PTS, which
// is every Intel part this extension targets. Absent otherwise; reads as null.
const PACKAGE_THROTTLE_COUNT = 'package_throttle_count';
const PACKAGE_LABEL = /^Package id \d+$/;
// `create_core_attrs()` labels a core channel "Core N", where N is the core id.
const CORE_LABEL = /^Core \d+$/;

/**
 * The counter directories, grouped by *physical* core.
 *
 * sysfs exposes `thermal_throttle` per logical CPU, but the thermal event is a
 * property of the core: on an SMT part both siblings' counters advance together.
 * Counting the directories would report "2 of 16 cores throttling" on an
 * 8-core chip where one core throttled — double the truth, against double the
 * total. So the siblings of a core become one group, and the rule asks whether
 * anything in that group moved.
 *
 * Every sibling is kept, and kept separate. Picking one as the core's
 * representative would leave that core blind to a throttle if it were later
 * offlined; collapsing them to a single number would let the reported value
 * switch source between polls, and these accumulators are per logical CPU, so
 * a switch reads as a jump — which the rule takes as proof of a throttle.
 *
 * Topology is read per CPU and either every eligible CPU has it or none is
 * grouped at all. A partial grouping would mix cores and threads in one list,
 * so "N of M cores" would be counting two different things at once.
 *
 * This runs once, at enable(). The list is deliberately fixed for the session:
 * the rule compares each poll with the one before it, and a list that grew or
 * shrank underneath that comparison would have no trustworthy delta. A CPU
 * offlined at enable() therefore stays out until the extension is reloaded, and
 * the "of M" denominator never moves.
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

        // The kernel already publishes this grouping, so take it rather than
        // rebuild it. `core_cpus_list` is documented as "human-readable list of
        // CPUs within the same core", rendered from one cpumask — so both
        // siblings of a core emit the identical string ("0-1"), and the string
        // itself is the key. No parsing: two CPUs are in the same core exactly
        // when the kernel gives them the same answer.
        //
        // `physical_package_id`, `die_id` and `core_id` are not a substitute:
        // the ABI calls all three platform-dependent, and older kernels do not
        // publish `die_id`, so two cores on different dies could share a key.
        //
        // `thread_siblings_list` is the same file's deprecated name, kept for
        // kernels older than the rename in 5.3.
        cpus.push({
            dir,
            key: sysfs.readText(`${cpu}/topology/core_cpus_list`)
                ?? sysfs.readText(`${cpu}/topology/thread_siblings_list`),
        });
    }

    // All or nothing: one CPU without topology means the whole list stays in
    // threads rather than becoming a mixture.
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
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string[]} paths
 * @returns {number|null}
 */
function hottest(sysfs, paths) {
    const readable = paths.map(path => degreesAt(sysfs, path)).filter(tempC => tempC !== null);
    return readable.length > 0 ? Math.max(...readable) : null;
}

/**
 * One temperature channel's three numbers, kept together.
 *
 * `create_core_attrs()` builds `_input`, `_crit` and — where the part has one —
 * `_max` from the same `temp_data`, so they describe one sensor. Splitting them
 * across channels is the one arithmetic this rule must never do.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {string|null} label
 * @param {string} channel  Attribute prefix, e.g. `…/hwmon2/temp2`.
 * @returns {{label: string|null, tempC: number|null,
 *            throttlePointC: number|null, targetC: number|null}}
 */
const sensorAt = (sysfs, label, channel) => ({
    label,
    tempC: degreesAt(sysfs, `${channel}_input`),
    throttlePointC: degreesAt(sysfs, `${channel}_crit`),
    targetC: degreesAt(sysfs, `${channel}_max`),
});

/**
 * Every sibling's counter, kept separate.
 *
 * Collapsing a core's siblings to one number here — the first readable, say —
 * would mean the reported value could switch source between polls, and the
 * accumulators are per logical CPU: they drift apart across an offline/online
 * cycle.  A switch would then look like a jump, and the rule reads any increase
 * as a confirmed throttle.  Keeping them apart lets the rule compare each CPU
 * with its own history.
 *
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {{coreGroups: string[][], cpuDirs: string[], zones: string[],
 *          channels: ReturnType<typeof findCoretempChannels>}} hardware
 * @returns {import('../domain/cpu.js').CpuReading}
 */
function read(sysfs, {coreGroups, cpuDirs, zones, channels}) {
    const at = ({label, channel}) => sensorAt(sysfs, label, channel);
    const packages = channels.packages.map(at);
    const cores = channels.cores.map(at);
    // The panel has room for one temperature.  With several packages it is the
    // one closest to its limit; without any, the core that is.
    const shown = tightestSensor(packages) ?? packages[0]
        ?? (zones.length > 0 ? {tempC: hottest(sysfs, zones)} : tightestSensor(cores));

    return {
        cores: coreGroups.map(siblings => siblings.map(dir => ({
            episodes: sysfs.readInt(`${dir}/${THROTTLE_COUNT}`),
            totalMs: sysfs.readInt(`${dir}/${THROTTLE_TOTAL_MS}`),
        }))),
        // Flat, and in the order discovery fixed: these are per-CPU copies of a
        // package-scope event, not a per-core signal, so grouping them by core
        // would invite the rule to count them.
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

        // The package attributes live in the same sysfs group as the core ones
        // and are created with them, so the CPUs that offered a core counter are
        // exactly the CPUs that can offer a package one.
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
            // Offered beside the temperature so the rules can measure headroom
            // rather than compare against an absolute number that means
            // something different on every part.
            throttlePointC: reading => reading?.throttlePointC ?? null,
        }];
    },
};
