// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Discovery: turn the driver registry into the component list a Monitor drives.
// Runs once, at enable(). A driver that fails, or re-uses a component id, loses its
// own components and no others.

/**
 * @typedef {object} Driver
 * @property {string} name      Human-readable, used in diagnostics.
 * @property {string} category  Hardware class: 'cpu' | 'gpu' | 'npu' | …
 * @property {(sysfs: import('../sysfs/port.js').Sysfs) => Promise<import('./monitor.js').Component[]>} discover
 *   Answers [] when the hardware is absent.
 *
 * @typedef {object} Discovery
 * @property {import('./monitor.js').Component[]} components
 * @property {string[]} missingCategories  Categories no driver found hardware for.
 */

/**
 * @param {readonly Driver[]} drivers
 * @param {import('../sysfs/port.js').Sysfs} sysfs
 * @param {(message: string) => void} onWarning
 * @returns {Promise<Discovery>}
 */
export async function discoverComponents(drivers, sysfs, onWarning) {
    const found = await Promise.all(drivers.map(async driver => {
        try {
            return await driver.discover(sysfs);
        } catch (error) {
            onWarning(`${driver.name} backend failed during discovery: ${error}`);
            return [];
        }
    }));

    const components = new Map();
    for (const component of found.flat()) {
        // They would share a popup row and a previous reading.
        if (components.has(component.id))
            onWarning(`Component id "${component.id}" is used twice: the second is ignored`);
        else
            components.set(component.id, component);
    }

    const foundCategories = new Set(
        drivers.filter((_, i) => found[i].length > 0).map(({category}) => category));
    const missingCategories = [...new Set(drivers.map(({category}) => category))]
        .filter(category => !foundCategories.has(category));

    return {components: distinctTitles([...components.values()]), missingCategories};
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
        return {...component, title: `${component.title} (${nth})`};
    });
}
