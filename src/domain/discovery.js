// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Discovery — turn the driver registry into the component list a Monitor drives.
// Runs once, at enable(). A driver that throws, returns junk or re-uses a
// component id loses its own components and no others.

/**
 * @typedef {object} Driver
 * @property {string} name      Human-readable, used in diagnostics.
 * @property {string} category  Hardware class: 'cpu' | 'gpu' | 'npu' | …
 * @property {(sysfs: import('../sysfs/port.js').Sysfs) => import('./monitor.js').Component[]} discover
 *   Returns [] when the hardware is absent.  Must not throw (enforced here anyway).
 *
 * @typedef {object} Discovery
 * @property {import('./monitor.js').Component[]} components
 * @property {string[]} missingCategories  Categories no driver found hardware for.
 */

/**
 * Turn whatever a driver returned into a frozen component of a known shape.
 *
 * `id` is read once, because the Monitor and the popup key by it. The methods are
 * wrapped rather than copied: on a class instance they live on the prototype,
 * where a spread does not reach them.
 *
 * @param {unknown} value
 * @returns {import('./monitor.js').Component}
 * @throws {TypeError} If it is not usable as a component.
 */
function normalize(value) {
    if (value === null || typeof value !== 'object')
        throw new TypeError(`expected an object, got ${value === null ? 'null' : typeof value}`);

    const id = value.id;
    if (typeof id !== 'string' || id === '')
        throw new TypeError('id must be a non-empty string');
    if (typeof value.title !== 'string')
        throw new TypeError('title must be a string');
    if (typeof value.read !== 'function' || typeof value.assess !== 'function')
        throw new TypeError('read and assess must be functions');

    // Copied by name: a new one in the Component contract must be added here.
    const projection = name => typeof value[name] === 'function'
        ? {[name]: reading => value[name](reading)}
        : {};

    return Object.freeze({
        id,
        title: value.title,
        read: () => value.read(),
        assess: (reading, previous, context) => value.assess(reading, previous, context),
        ...projection('temperatureC'),
        ...projection('throttlePointC'),
    });
}

/**
 * @param {Driver[]} drivers
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {(message: string) => void} [onWarning]
 * @returns {Discovery}
 */
export function discoverComponents(drivers, sysfs, onWarning) {
    const components = [];
    const claimedIds = new Set();
    const foundCategories = new Set();

    for (const driver of drivers) {
        let discovered;
        try {
            discovered = driver.discover(sysfs);
        } catch (error) {
            onWarning?.(`${driver.name} backend failed during discovery: ${error}`);
            continue;
        }
        if (discovered === undefined || discovered === null) continue;
        if (!Array.isArray(discovered)) {
            onWarning?.(`${driver.name} backend returned ${typeof discovered}, not a component list`);
            continue;
        }

        let kept = 0;
        for (const component of discovered) {
            // Reading a property can run a getter, and a getter can throw.
            let claimed;
            try {
                claimed = normalize(component);
            } catch (error) {
                onWarning?.(
                    `${driver.name} backend returned something that is not a component: ${error}`);
                continue;
            }

            if (claimedIds.has(claimed.id)) {
                // They would share a popup row and a previous reading.
                onWarning?.(
                    `${driver.name} backend re-used component id "${claimed.id}" — ignored`);
                continue;
            }
            claimedIds.add(claimed.id);
            components.push(claimed);
            kept++;
        }
        if (kept > 0) foundCategories.add(driver.category);
    }

    const allCategories = new Set(drivers.map(driver => driver.category));
    const missingCategories = [...allCategories].filter(category => !foundCategories.has(category));

    return {components: distinctTitles(components), missingCategories};
}

/**
 * Number the components that share a title, such as the render engines of an
 * integrated and a discrete GPU.  Done here because they can belong to different
 * drivers, neither of which knows of the other.
 *
 * @param {import('./monitor.js').Component[]} components
 * @returns {import('./monitor.js').Component[]}
 */
function distinctTitles(components) {
    return components.map(component => {
        const sharing = components.filter(({title}) => title === component.title);
        if (sharing.length === 1) return component;
        const nth = sharing.indexOf(component) + 1;
        return Object.freeze({...component, title: `${component.title} (${nth})`});
    });
}
