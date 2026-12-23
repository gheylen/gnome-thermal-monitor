// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Runs inside a headless GNOME Shell beside the real extension; see ../run.sh.
//
// Covers what no other suite can reach: that `extension.js` enables, draws,
// notifies and tears down against the shell's own modules.  The rules are tested
// elsewhere, so the states drawn here are hand-written snapshots — a machine
// cannot be asked to throttle on cue.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import System from 'system';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const UUID = GLib.getenv('TTM_UUID');
const SHOTS = GLib.getenv('TTM_SHOTS');
const ACTIVE = 1;

let failures = 0;
const say = line => console.log(`[probe] ${line}`);

function check(name, condition, detail = '') {
    if (!condition) failures++;
    say(`${condition ? 'ok' : 'not ok'} - ${name}${condition || !detail ? '' : ` (${detail})`}`);
}

const sleep = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});

/** Poll for a condition: a fixed sleep is either slow or flaky. */
async function until(condition, limitMs = 5000) {
    for (let waited = 0; waited < limitMs; waited += 50) {
        if (condition()) return true;
        await sleep(50);
    }
    return condition();
}

/** The top-right of the screen: the panel button and whatever hangs off it. */
const corner = (width, height) => [global.stage.width - width, 0, width, height];

async function shoot(name, [x, y, width, height] = corner(400, 400)) {
    const stream = Gio.File.new_for_path(`${SHOTS}/${name}.png`)
        .replace(null, false, Gio.FileCreateFlags.NONE, null);
    const shot = new Shell.Screenshot();
    await new Promise((resolve, reject) => {
        shot.screenshot_area(x, y, width, height, stream,
            (source, result) => {
                try {
                    resolve(source.screenshot_area_finish(result));
                } catch (error) {
                    reject(error);
                }
            });
    });
    stream.close(null);
}

const button = () => Main.panel.statusArea[UUID];
const ourSources = () => Main.messageTray.getSources()
    .filter(source => source.title === 'Thermal Throttle Monitor');

const MACHINE = {
    confirmed: ['confirmed', '96°C',
        '3 of 8 cores throttled since the last check (worst core: 1.2 s)'],
    high: ['high', '97°C', '3°C below the throttle point (100°C) — reached your 94°C setting'],
    medium: ['medium', '91°C', '9°C below the throttle point (100°C)'],
    calm: ['low', '58°C', '42°C below the throttle point (100°C)'],
};

/** A snapshot of a Core Ultra laptop whose CPU is in the given state. */
function snapshotOf(state, over = {}) {
    const [level, summary, detail] = MACHINE[state];
    return {
        level,
        nominal: level === 'low',
        temperatureC: parseInt(summary),
        throttlingCount: level === 'confirmed' ? 3 : null,
        throttleStarted: false,
        lingerUntilMs: null,
        components: [
            {id: 'cpu', title: 'CPU', level, summary, detail},
            level === 'low'
                ? {id: 'gpu', title: 'GPU — Render', level: 'low', summary: 'Nominal',
                    detail: '1900 / 2000 MHz'}
                : level === 'confirmed'
                    ? {id: 'gpu', title: 'GPU — Render', level, summary: 'Throttled',
                        detail: '1350 / 2000 MHz — slowed down by voltage regulator heat'}
                    : {id: 'gpu', title: 'GPU — Render', level: 'low', summary: 'Below maximum',
                        detail: '1350 / 2000 MHz — P-state, power or current limit'},
            {id: 'media', title: 'GPU — Media/Codec', level: 'idle', summary: 'Idle',
                detail: '0 / 1200 MHz'},
            {id: 'npu', title: 'NPU', level: 'low', summary: 'Active',
                detail: `950 / 1950 MHz (49%)${level === 'low' ? '' : ` — CPU ${100 - parseInt(summary)}°C below its throttle point`}`},
        ],
        ...over,
    };
}

/** A second indicator over an invented machine, built from the real class. */
function stage(components) {
    const real = button();
    const actor = new real.constructor(real._settings,
        {thermometer: real._thermometer, openPreferences: () => {}});
    Main.panel.addToStatusArea('ttm-stage', actor);
    actor.watch({components, reassess: () => null});
    return actor;
}

async function run() {
    await until(() => !Main.layoutManager._startingUp);
    Main.overview.hide();
    await until(() => !Main.overview.visible);

    Main.messageTray.bannerBlocked = true;

    // ── The shipped extension, on whatever hardware this is ────────────────

    const extension = Main.extensionManager.lookup(UUID);
    await until(() => button()?._label.text);
    check('the extension is active', extension?.state === ACTIVE,
        `state ${extension?.state} ${extension?.error ?? ''}`);
    if (!button()) return;

    const settings = button()._settings;
    check('the first poll drew a label', button()._label.text.length > 0);
    check('and an accessible name',
        button().accessible_name?.startsWith('Thermal throttle monitor: '));

    settings.set_int('poll-interval', 1);
    button().menu.open();
    await sleep(2500);
    check('the menu opens', button().menu.isOpen);
    for (const row of button()._rows.values()) {
        check(`the row "${row._title.text}" is drawn, spoken and focusable`,
            row._state.text !== '' && row.can_focus && row.reactive
                && row.accessible_name.startsWith(`${row._title.text}: ${row._state.text}`)
                && row.accessible_name.endsWith(row._detail.text), row.accessible_name);
    }
    say(`#   this machine: ${button()._label.text}`);
    await shoot('live');
    button().menu.close();
    settings.set_int('poll-interval', 60);

    const label = button()._label.text;
    settings.set_boolean('custom-temperatures', true);
    check('a settings change redraws without polling', button()._label.text === label);
    settings.reset('custom-temperatures');
    settings.set_boolean('show-temperature', false);
    check('the temperature can be hidden', !button()._label.visible);
    await shoot('icon-only', corner(400, 60));
    settings.reset('show-temperature');
    check('and comes back', button()._label.visible);

    // ── Notifications ──────────────────────────────────────────────────────

    button()._notify(snapshotOf('confirmed'));
    check('a notification arrives under our own name', ourSources().length === 1);
    ourSources()[0]?.notifications[0]?.destroy();
    check('dismissing it retires the source', ourSources().length === 0);
    button()._notify(snapshotOf('confirmed'));
    check('and the next one still arrives', ourSources().length === 1);
    ourSources()[0]?.notifications[0]?.destroy();

    // Nobody touches this machine, so the first banner stays until the second comes.
    const tray = Main.messageTray;
    const shown = () => tray._notificationState === MessageTray.State.SHOWN
        && tray._banner && tray._notification?.source === ourSources()[0];
    for (const source of tray.getSources()) source.destroy();
    tray.bannerBlocked = false;
    button()._notify(snapshotOf('confirmed'));
    check('it is shown on the screen', await until(shown));
    const newer = snapshotOf('confirmed');
    newer.components[0].detail = '5 of 8 cores throttled since the last check (worst core: 2.0 s)';
    button()._notify(newer);
    await sleep(500);
    check('a newer one takes its place', ourSources()[0]?.notifications.length === 1,
        `${ourSources()[0]?.notifications.length} in the list`);
    check('and its place on the screen', tray._banner && tray._notification?.body.includes('5 of 8 cores'),
        tray._notification?.body ?? 'no banner');
    await shoot('notification', [(global.stage.width - 600) / 2, 0, 600, 200]);
    tray._expireNotification();
    button()._notify(snapshotOf('confirmed'));
    check('also while the last one slides out', await until(shown));
    ourSources()[0]?.notifications[0]?.destroy();
    await until(() => !tray._banner);

    const banners = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    banners.set_boolean('show-banners', false);
    button()._notify(snapshotOf('confirmed'));
    await sleep(300);
    check('Do Not Disturb keeps it off the screen', !tray._banner);
    const missed = ourSources()[0]?.notifications[0]?.datetime;
    banners.reset('show-banners');
    button()._notify(snapshotOf('confirmed'));
    check('and not the next one, with the same words', await until(shown));
    check('which has a time of its own',
        ourSources()[0]?.notifications[0]?.datetime.difference(missed) > 0);
    ourSources()[0]?.notifications[0]?.destroy();
    await until(() => !tray._banner);
    tray.bannerBlocked = true;
    button()._notify(snapshotOf('confirmed'));

    // ── Hiding ─────────────────────────────────────────────────────────────

    settings.set_boolean('hide-when-nominal', true);
    const render = state => button()._render({...snapshotOf(state), components: []});
    render('calm');
    check('hide-when-nominal hides a calm indicator', !button().container.visible);
    render('medium');
    button().menu.open();
    render('calm');
    check('but not while its menu is open', button().container.visible && button().menu.isOpen);
    button().menu.close();
    render('calm');
    render('medium');
    check('and a warning brings it back', button().container.visible);
    settings.set_boolean('hide-when-nominal', false);

    // ── Every state, drawn ─────────────────────────────────────────────────

    const actor = stage(snapshotOf('calm').components);
    button().container.visible = false;
    for (const state of Object.keys(MACHINE)) {
        actor._render(snapshotOf(state));
        const {level} = snapshotOf(state);
        check(`the panel shows ${level} by its own class and icon`,
            actor._panel.style_class === `ttm-panel ttm-${level}`
            && (actor._icon.gicon === actor._warning) === ['confirmed', 'high'].includes(level),
            actor._panel.style_class);
        await sleep(200);
        const box = actor.get_transformed_extents();
        await shoot(`panel-${state}`,
            [box.get_x(), 0, box.get_width(), Main.panel.height].map(Math.round));
    }
    actor.menu.open();
    await sleep(600);
    for (const state of Object.keys(MACHINE)) {
        actor._render(snapshotOf(state));
        await sleep(400);
        await shoot(state);
    }
    check('a calm panel has no recovery note', !actor._note.visible);
    actor._render(snapshotOf('calm', {level: 'confirmed', nominal: false}));
    check('a lingering panel says why it is still red', actor._note.visible);
    await sleep(400);
    await shoot('linger');

    const rowFits = [...actor._rows.values()].every(row =>
        row._state.get_transformed_extents().get_x() + row._state.width
            <= row.get_transformed_extents().get_x() + row.width + 1);
    check('no state label is pushed out of its row', rowFits);

    const crowded = snapshotOf('calm');
    Object.assign(crowded.components[2], {
        title: 'GPU — Media/Codec (1)', level: 'low', summary: 'Frequency limited',
        detail: '1000 / 1200 MHz ceiling — set by software, not the hardware',
    });
    actor._render(crowded);
    await sleep(200);
    check('a long title is never cut off',
        !actor._rows.get('media')._title.clutter_text.get_layout().is_ellipsized());

    const weights = Object.keys(MACHINE).map(state => {
        actor._render(snapshotOf(state));
        return actor._label.get_theme_node().get_font().get_weight();
    });
    check('the panel text keeps the weight of the panel in every state',
        new Set(weights).size === 1, weights.join(', '));

    actor._render(snapshotOf('confirmed'));
    const gap = () => {
        const [icon, label] = [actor._icon, actor._label].map(part => part.get_transformed_extents());
        return Math.round(Math.max(label.get_x() - icon.get_x() - icon.get_width(),
            icon.get_x() - label.get_x() - label.get_width()));
    };
    const leftToRight = gap();
    const mirrored = [actor, actor.menu.actor];
    mirrored.forEach(part => part.set_text_direction(Clutter.TextDirection.RTL));
    await sleep(300);
    await shoot('right-to-left');
    say(`#   icon to label: ${leftToRight} px, mirrored ${gap()} px`);
    check('a right-to-left panel keeps the gap beside its icon', leftToRight > 0 && gap() === leftToRight);
    mirrored.forEach(part => part.set_text_direction(Clutter.TextDirection.LTR));
    await sleep(300);

    const theme = St.ThemeContext.get_for_stage(global.stage);
    const [row] = actor._rows.values();
    const titleToReading = () => {
        const box = row._title.get_allocation_box();
        return Math.round(row._reading.get_allocation_box().x1 - box.x2);
    };
    const single = titleToReading();
    theme.scale_factor = 2;
    await sleep(500);
    check('spacing in the popup follows the display scale', titleToReading() === 2 * single,
        `${single} px, then ${titleToReading()} px`);
    theme.scale_factor = 1;
    await sleep(300);

    const desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    actor.menu.close(); // an open menu does not follow its button
    desktop.set_double('text-scaling-factor', 1.5);
    await sleep(500);
    actor.menu.open();
    await sleep(400);
    await shoot('large-text', corner(760, 640));
    actor.menu.close();
    desktop.reset('text-scaling-factor');
    desktop.set_string('color-scheme', 'prefer-light');
    await sleep(500);
    actor.menu.open();
    await sleep(400);
    await shoot('light');
    actor.menu.close();
    actor.destroy();

    const empty = stage([]);
    empty._render({...snapshotOf('calm'), level: 'unknown', temperatureC: null, components: []});
    await sleep(200); // laid out first, or the menu has nothing to hang off
    empty.menu.open();
    await sleep(400);
    await shoot('no-hardware', corner(400, 160));
    empty.destroy();

    // ── A driver that stops answering ──────────────────────────────────────

    for (const component of button()._monitor.components.slice(0, 1)) {
        component.read = () => new Promise(() => {});
        settings.set_int('poll-interval', 1);
        const row = button()._rows.get(component.id);
        check('a driver that stops answering says so',
            await until(() => row._state.text === 'No data'), row._state.text);
    }

    // ── Teardown ───────────────────────────────────────────────────────────

    const {menu, container} = button();
    const gone = new Set();
    menu.connect('destroy', () => gone.add('menu'));
    container.connect('destroy', () => gone.add('container'));
    // Everything that could still call this monitor afterwards: both timers and the
    // settings signal.
    const old = button();
    const {_monitor: monitor} = old;
    const calls = [];
    for (const name of ['read', 'reassess']) {
        const original = monitor[name];
        monitor[name] = (...args) => {
            calls.push(name);
            return original.apply(monitor, args);
        };
    }
    settings.set_int('poll-interval', 1);
    button()._scheduleLingerExpiry(GLib.get_monotonic_time() / 1000 + 1500);
    // Open, because that is how a screen lock can find it.
    menu.open();
    await sleep(400);
    Main.extensionManager.disableExtension(UUID);
    check('disabling removes the indicator', await until(() => !button()));
    old._monitor = monitor; // which it let go of, and with it the calls to count
    check('and its open menu', gone.has('menu'));
    check('and its slot in the panel', gone.has('container'));
    check('and its notifications', ourSources().length === 0);
    calls.length = 0;
    settings.set_boolean('show-temperature', false);
    await sleep(1800);
    check('and its timers and settings signal', calls.length === 0, calls.join(', '));
    settings.reset('show-temperature');
    settings.reset('poll-interval');
    Main.extensionManager.enableExtension(UUID);
    check('it can be enabled again', await until(() => button()?._label.text));

    // The shell keeps a destroyed panel button in memory, so the button has to let go.
    const kept = new Set(['_monitor', '_rows']);
    const memory = new FinalizationRegistry(name => kept.delete(name));
    for (const name of kept) memory.register(button()[name], name);
    Main.extensionManager.disableExtension(UUID);
    check('disabling frees the monitor and its rows', await until(() => {
        System.gc();
        return kept.size === 0;
    }), [...kept].join(', '));
    Main.extensionManager.enableExtension(UUID);
    await until(() => button()?._label.text);

    // The hardware is read asynchronously, so a lock screen can come at any moment.
    const slots = () => Main.panel._rightBox.get_children().length;
    const {stateObj} = extension;
    const before = slots();
    const late = button();
    await until(() => !late._polling);
    let answer;
    let updates = 0;
    const pending = late._monitor;
    pending.read = () => new Promise(resolve => { answer = resolve; });
    pending.update = () => { updates++; };
    late._refresh();
    stateObj.disable();
    late._monitor = pending;
    answer([]);
    await sleep(50);
    check('a read that ends after switching off is dropped', updates === 0);
    stateObj.enable();
    for (const wait of [null, 0, 1, 2, 5, 10, 20, 40]) {
        stateObj.disable();
        stateObj.enable();
        if (wait !== null) await sleep(wait);
    }
    check('its slot stays hidden until there is something to show', !button().container.visible
        || button()._label.text !== '');
    check('switching off during a read leaves one indicator, and it works',
        await until(() => button()?._label.text) && slots() === before, `${slots()} slots, was ${before}`);
    const polled = button()._monitor;
    let reads = 0;
    const {read} = polled;
    polled.read = () => { reads++; return read.call(polled); };
    await Promise.all([button()._refresh(), button()._refresh(), button()._refresh()]);
    check('polls do not overlap', reads === 1, `${reads} reads`);
    await sleep(400); // let it be laid out before the shell exits
}

// Disabling an extension makes the shell restart those enabled after it, which
// can include this one.
let started = false;

export default class Probe {
    enable() {
        if (started) return;
        started = true;
        run().catch(error => check('the probe ran to the end', false, `${error}\n${error.stack}`))
            .finally(() => {
                say(failures === 0 ? '# all shell checks passed' : `# ${failures} failed`);
                global.context.terminate();
            });
    }

    disable() {}
}
