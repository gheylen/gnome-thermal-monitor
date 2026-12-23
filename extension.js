// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Thermal Throttle Monitor — GNOME Shell adapter.
//
// This file is the driving side of the hexagon and nothing else: it owns St
// widgets, GLib timers, and GSettings, and it knows no hardware and no rules.
// Every decision it renders was made by src/domain/monitor.js and worded by
// src/presentation.js, both of which run under plain Node in the test suite.
//
// See docs/ARCHITECTURE.md.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {discoverComponents} from './src/domain/discovery.js';
import {Monitor} from './src/domain/monitor.js';
import {NO_THRESHOLDS, Thresholds} from './src/domain/thresholds.js';
import {CATEGORY_WARNINGS, DRIVERS} from './src/hardware/index.js';
import * as log from './src/log.js';
import {
    componentRow, isAlert, lingerNote, notificationDue, panelAccessibleName, panelLabel, styleClassFor,
    throttleNotification,
} from './src/presentation.js';
import {gioSysfs} from './src/sysfs/gio.js';

const TITLE = 'Thermal Throttle Monitor';

/** Outlives the indicator, which every screen lock destroys. */
let lastNotifiedMs = null;

/** Monotonic milliseconds — immune to wall-clock jumps across suspend. */
const monotonicNowMs = () => GLib.get_monotonic_time() / 1000;

/** Secondary text: readable in a dark or a light popup, whatever the theme. */
const DIM_OPACITY = 178;

/**
 * Swap one level class for another, touching the actor only when it changes.
 *
 * @param {St.Widget} actor
 * @param {string|null} from
 * @param {string} to
 * @returns {string} `to`, for the caller to remember.
 */
function swapStyleClass(actor, from, to) {
    if (from === to) return to;
    if (from !== null) actor.remove_style_class_name(from);
    actor.add_style_class_name(to);
    return to;
}

/**
 * One component's popup row: title, reading and state on a line, detail below.
 *
 * Focusable but not activatable.  An insensitive item would be greyed out by the
 * theme and skipped by the keyboard, which is how a screen reader moves through
 * a menu.
 */
const ComponentItem = GObject.registerClass(
class ComponentItem extends PopupMenu.PopupBaseMenuItem {
    constructor() {
        super({activate: false, hover: false});
        this.setOrnament(PopupMenu.Ornament.HIDDEN);
        this._stateClass = null;

        this._title = new St.Label({style_class: 'ttm-title'});
        this._reading = new St.Label({x_expand: true, opacity: DIM_OPACITY});
        this._state = new St.Label({
            style_class: 'ttm-state',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._detail = new St.Label({opacity: DIM_OPACITY});
        this._detail.clutter_text.line_wrap = true;

        const heading = new St.Widget({
            layout_manager: new Clutter.BoxLayout({spacing: 8}),
        });
        heading.add_child(this._title);
        heading.add_child(this._reading);
        heading.add_child(this._state);

        // Clutter's layout rather than St.BoxLayout: the latter spells vertical
        // `vertical` up to GNOME 47 and `orientation` from 48, and 51 dropped
        // the old name.
        const column = new St.Widget({
            x_expand: true,
            layout_manager: new Clutter.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                spacing: 2,
            }),
        });
        column.add_child(heading);
        column.add_child(this._detail);
        this.add_child(column);
    }

    /** @param {import('./src/domain/monitor.js').Snapshot['components'][number]} component */
    update(component) {
        const row = componentRow(component);
        this._title.text = row.title;
        this._reading.text = row.reading;
        this._state.text = row.state;
        this._stateClass = swapStyleClass(
            this._state, this._stateClass, styleClassFor(component.level));
        this._detail.text = row.detail;
        this._detail.visible = row.detail !== '';
        this.accessible_name = row.spoken;
    }
});

const ThermalIndicator = GObject.registerClass(
class ThermalIndicator extends PanelMenu.Button {
    /**
     * @param {Gio.Settings} settings
     * @param {Monitor} monitor
     * @param {{thermometer: Gio.Icon, openPreferences: () => void}} shell
     */
    constructor(settings, monitor, {thermometer, openPreferences}) {
        super(0.0, TITLE);
        this._settings = settings;
        this._monitor = monitor;
        this._pollTimer = null;
        this._lingerTimer = null;
        this._lingerDeadline = null;
        this._accessibleName = null;
        this._notificationSource = null;

        this._thermometer = thermometer;
        this._warning = Gio.ThemedIcon.new('dialog-warning-symbolic');
        this._icon = new St.Icon({
            gicon: this._thermometer,
            style_class: 'ttm-panel-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._panel = new St.BoxLayout({
            style_class: 'ttm-panel',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._panel.add_child(this._icon);
        this._panel.add_child(this._label);
        this._panelClass = null;
        this.add_child(this._panel);

        this._rows = this._buildMenu(openPreferences);

        this._settingsHandler = this._settings.connect('changed', (_settings, key) => {
            // No settings write takes the hardware.  A spin button writes on
            // every step, and polling for each would read all of sysfs inside
            // the compositor and chop the throttle-delta window into slivers a
            // burst can hide between.  Changing the interval re-arms the timer;
            // everything else redraws the poll we already have.
            if (key === 'poll-interval') this._armPollTimer();
            else this._redraw();
        });

        // Cleanup runs from the `destroy` signal, not from a `destroy()` method
        // override: when gnome-shell tears the panel down from C it emits the
        // signal without ever calling a JS override, and the timers would
        // outlive the actor.  `actor.destroy()` emits it too, so both paths are
        // covered by the one handler.
        //
        // The handler must NOT be called `_onDestroy`.  PanelMenu.ButtonBox
        // binds `this._onDestroy` at construction, and that lookup finds the
        // most derived definition — so naming ours that silently replaces the
        // shell's own teardown, which is what destroys the popup menu (parented
        // to Main.uiGroup, not to us) and the panel container.
        this.connect('destroy', () => this._stopWork());
    }

    /**
     * Begin polling.  Kept out of the constructor so that a failure here leaves
     * a fully-built indicator the caller can still destroy.
     */
    start() {
        this._refresh();
        this._armPollTimer();
    }

    // ── Menu ───────────────────────────────────────────────────────────────

    /**
     * @param {() => void} openPreferences
     * @returns {Map<string, ComponentItem>}
     */
    _buildMenu(openPreferences) {
        const rows = new Map();
        const notice = text => {
            const item = new PopupMenu.PopupMenuItem(text, {activate: false, hover: false});
            this.menu.addMenuItem(item);
            return item;
        };

        this.menu.box.add_style_class_name('ttm-popup');
        this._note = notice('');
        this._note.label.add_style_class_name('ttm-note');
        this._note.visible = false;

        if (this._monitor.components.length === 0)
            notice('No supported hardware found');

        for (const {id} of this._monitor.components) {
            const row = new ComponentItem();
            this.menu.addMenuItem(row);
            rows.set(id, row);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Settings', openPreferences);
        return rows;
    }

    // ── Polling ────────────────────────────────────────────────────────────

    /** (Re)start the poll timer at the configured interval.  Does not poll. */
    _armPollTimer() {
        this._clearTimer('_pollTimer');
        // The schema's <range> already keeps this at 1 or above, and GSettings
        // falls back to the default for an out-of-range value.  Clamp anyway:
        // a zero-second timeout would spin the compositor's main loop.
        const intervalSeconds = Math.max(1, this._settings.get_int('poll-interval'));
        this._pollTimer = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, intervalSeconds,
            () => { this._refresh(); return GLib.SOURCE_CONTINUE; });
    }

    /** @returns {Thresholds} */
    _thresholds() {
        if (!this._settings.get_boolean('custom-temperatures')) return NO_THRESHOLDS;
        return new Thresholds(
            this._settings.get_int('temp-warn'),
            this._settings.get_int('temp-crit'));
    }

    _applyLinger() {
        this._monitor.lingerMs = this._settings.get_int('linger-seconds') * 1000;
    }

    /** Poll the hardware and draw the result.  Never allowed to throw into GLib. */
    _refresh() {
        try {
            this._applyLinger();
            this._render(this._monitor.poll(this._thresholds()));
        } catch (cause) {
            log.error('Poll failed:', cause);
        }
    }

    /**
     * Redraw after a settings change.  A settings write arrives on every step of
     * a spin button, so this re-answers the last poll rather than taking the
     * hardware — and the poll's own timing, linger and notification edge are
     * left alone.
     */
    _redraw() {
        try {
            this._applyLinger();
            const snapshot = this._monitor.reassess(this._thresholds());
            if (snapshot !== null) this._render(snapshot);
        } catch (cause) {
            log.error('Redraw failed:', cause);
        }
    }

    // ── Rendering ──────────────────────────────────────────────────────────

    /** @param {import('./src/domain/monitor.js').Snapshot} snapshot */
    _render(snapshot) {
        this._panelClass = swapStyleClass(
            this._panel, this._panelClass, styleClassFor(snapshot.level));
        this._icon.gicon = isAlert(snapshot.level) ? this._warning : this._thermometer;
        this._label.text = panelLabel(snapshot, this._settings.get_boolean('show-temperature'));
        this._label.visible = this._label.text !== '';

        // St.Label already ignores an unchanged text; the accessible name does
        // not, and notifying ATK on every poll for a string that has not moved
        // is work nobody asked for.
        const accessibleName = panelAccessibleName(snapshot);
        if (accessibleName !== this._accessibleName) {
            this.accessible_name = accessibleName;
            this._accessibleName = accessibleName;
        }

        const note = lingerNote(snapshot);
        this._note.label.text = note;
        this._note.visible = note !== '';

        for (const component of snapshot.components)
            this._rows.get(component.id)?.update(component);

        if (this._settings.get_boolean('notify-on-throttle'))
            this._notifyIfDue(snapshot);

        this._setVisible(!(this._settings.get_boolean('hide-when-nominal') && snapshot.nominal));
        this._scheduleLingerExpiry(snapshot.lingerUntilMs);
    }

    /**
     * The panel owns the button's container, so collapsing that is what removes
     * the indicator without leaving a gap behind.
     *
     * @param {boolean} visible
     */
    _setVisible(visible) {
        if (this.container.visible === visible) return;
        if (!visible) this.menu.close();
        this.container.visible = visible;
    }

    /**
     * This extension's own notification source, created on first use.
     *
     * The shell destroys a source once its last notification is dismissed
     * (`Source._onNotificationDestroy()` calls `this.destroy()` at zero), so the
     * cached reference has to be dropped with it — adding a notification to a
     * disposed source would silently show nothing.
     *
     * @returns {MessageTray.Source}
     */
    _source() {
        if (this._notificationSource) return this._notificationSource;

        const source = new MessageTray.Source({
            title: TITLE,
            iconName: 'dialog-warning-symbolic',
        });
        source.connect('destroy', () => {
            this._notificationSource = null;
        });
        Main.messageTray.add(source);

        this._notificationSource = source;
        return source;
    }

    /** @param {import('./src/domain/monitor.js').Snapshot} snapshot */
    _notifyIfDue(snapshot) {
        const nowMs = Date.now();
        const intervalMs = this._settings.get_int('notify-interval') * 60_000;
        if (!notificationDue(snapshot, lastNotifiedMs, nowMs, intervalMs)) return;
        lastNotifiedMs = nowMs;
        this._notify(snapshot);
    }

    /** @param {import('./src/domain/monitor.js').Snapshot} snapshot */
    _notify(snapshot) {
        const source = this._source();
        const {title, body} = throttleNotification(snapshot);

        // Not transient, unlike `Main.notify()`: a missed banner should still be in
        // the message list, until it is dismissed or the screen locks.
        source.addNotification(new MessageTray.Notification({source, title, body}));
    }

    /**
     * The panel stays red for a while after the last confirmed event.  Nothing
     * else would repaint it when that window closes between polls, so wake up
     * exactly once at the end of it.
     *
     * @param {number|null} lingerUntilMs
     */
    _scheduleLingerExpiry(lingerUntilMs) {
        // Every poll during a linger reports the same deadline.  Re-arming the
        // timer each time would churn a GLib source for no reason, so only act
        // when the deadline actually moves.
        if (lingerUntilMs === this._lingerDeadline) return;
        this._lingerDeadline = lingerUntilMs;

        this._clearTimer('_lingerTimer');
        if (lingerUntilMs === null) return;

        const remaining = Math.max(0, Math.ceil(lingerUntilMs - monotonicNowMs()));
        this._lingerTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, remaining, () => {
            this._lingerTimer = null;
            this._lingerDeadline = null; // so the poll below can re-arm if needed
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Teardown ───────────────────────────────────────────────────────────

    /** @param {'_pollTimer'|'_lingerTimer'} field */
    _clearTimer(field) {
        if (this[field] === null) return;
        GLib.source_remove(this[field]);
        this[field] = null;
    }

    /**
     * Withdraw our notifications: a source left in the tray would outlive the
     * code that answers for it.
     *
     * Called from `disable()` rather than from `_stopWork()`, because the
     * `destroy` signal also fires while the shell itself is exiting, when the
     * message tray's other listeners are already gone.
     */
    clearNotifications() {
        this._notificationSource?.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
    }

    /**
     * Release everything this indicator owns.  Idempotent: the `destroy` signal
     * is emitted once, but not always by us.
     *
     * Deliberately not named `_onDestroy` — see the constructor.
     */
    _stopWork() {
        if (this._settingsHandler !== undefined) {
            this._settings.disconnect(this._settingsHandler);
            this._settingsHandler = undefined;
        }
        this._clearTimer('_pollTimer');
        this._clearTimer('_lingerTimer');
        this._lingerDeadline = null;
        this._rows = new Map();
    }
});

export default class ThermalThrottleMonitorExtension extends Extension {
    enable() {
        try {
            const {components, missingCategories} =
                discoverComponents(DRIVERS, gioSysfs, log.warn);
            for (const category of missingCategories) {
                const message = CATEGORY_WARNINGS[category];
                if (message) log.warn(message);
            }

            const monitor = new Monitor(components, {
                now: monotonicNowMs,
                onError: (id, cause) => log.error(`Component "${id}" failed:`, cause),
            });
            this._indicator = new ThermalIndicator(this.getSettings(), monitor, {
                thermometer: Gio.FileIcon.new(
                    this.dir.get_child('icons').get_child('ttm-thermometer-symbolic.svg')),
                openPreferences: () => this.openPreferences(),
            });
            Main.panel.addToStatusArea(this.uuid, this._indicator);
            this._indicator.start();
        } catch (cause) {
            // Rethrown, so that the shell logs it and shows the extension as failed.
            this.disable();
            throw cause;
        }
    }

    disable() {
        this._indicator?.clearNotifications();
        this._indicator?.destroy();
        this._indicator = null;
    }
}
