// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// The GNOME Shell adapter: widgets, timers and settings. What the hardware says is
// judged in src/domain/ and worded in src/presentation.js.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {discoverComponents} from './src/domain/discovery.js';
import {Monitor} from './src/domain/monitor.js';
import {NotificationGate} from './src/domain/notifications.js';
import {NO_THRESHOLDS, Thresholds} from './src/domain/thresholds.js';
import {CATEGORY_WARNINGS, DRIVERS} from './src/hardware/index.js';
import * as log from './src/log.js';
import {
    componentRow, isAlert, lingerNote, panelAccessibleName, panelLabel, styleClassFor, throttleNotification,
} from './src/presentation.js';
import {createSysfs} from './src/sysfs/gio.js';

const TITLE = 'Thermal Throttle Monitor';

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
 * Focusable but not activatable. An insensitive item would be greyed out by the
 * theme and skipped by the keyboard, which is how a screen reader moves through
 * a menu.
 */
const ComponentItem = GObject.registerClass(
class ComponentItem extends PopupMenu.PopupBaseMenuItem {
    constructor() {
        super({activate: false, hover: false});
        this.track_hover = false; // or the theme lights it up like a button
        this._stateClass = null;

        this._title = new St.Label({style_class: 'ttm-title'});
        this._reading = new St.Label({x_expand: true, opacity: DIM_OPACITY});
        this._state = new St.Label({
            style_class: 'ttm-state',
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Where a line is too long, the reading gives way: the title tells two GPUs apart.
        for (const label of [this._title, this._state])
            label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._detail = new St.Label({style_class: 'ttm-detail', opacity: DIM_OPACITY});
        this._detail.clutter_text.line_wrap = true;

        const heading = new St.BoxLayout({style_class: 'ttm-heading'});
        heading.add_child(this._title);
        heading.add_child(this._reading);
        heading.add_child(this._state);

        // St.BoxLayout calls this `vertical` up to GNOME 47, and `orientation` since 48.
        const column = new St.Widget({
            x_expand: true,
            layout_manager: new Clutter.BoxLayout({orientation: Clutter.Orientation.VERTICAL}),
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
     * @param {{thermometer: Gio.Icon, openPreferences: () => void}} shell
     */
    constructor(settings, {thermometer, openPreferences}) {
        super(0.0, TITLE);
        this._settings = settings;
        this._openPreferences = openPreferences;
        this._cancellable = new Gio.Cancellable();
        this._monitor = null;
        this._polling = false;
        this._settingsHandler = null;
        this._pollTimer = null;
        this._lingerTimer = null;
        this._lingerDeadline = null;
        this._notificationSource = null;
        this._notificationGate = new NotificationGate();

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

        // The signal rather than a `destroy()` override: when the shell tears the panel
        // down from C, only the signal arrives. Never name the handler `_onDestroy`:
        // PanelMenu.ButtonBox binds that name, and ours would replace its teardown.
        this.connect('destroy', () => this.stop());
    }

    /**
     * Find the hardware, then poll it. The panel slot is already taken, so that the
     * place among the other indicators does not depend on how long this takes, and
     * hidden until there is something to show.
     */
    async start() {
        this.container.hide();
        const {components, missingCategories} =
            await discoverComponents(DRIVERS, createSysfs(this._cancellable), log.warn);
        if (this._cancellable.is_cancelled()) return;

        for (const category of missingCategories)
            if (CATEGORY_WARNINGS[category]) log.warn(CATEGORY_WARNINGS[category]);

        this.watch(new Monitor(components, {
            now: monotonicNowMs,
            onError: (id, cause) => log.error(`Component "${id}" failed:`, cause),
        }));
        this._armPollTimer();
        await this._refresh();
    }

    stop() {
        this._cancellable.cancel();
        if (this._settingsHandler !== null) {
            this._settings.disconnect(this._settingsHandler);
            this._settingsHandler = null;
        }
        if (this._pollTimer !== null) {
            GLib.source_remove(this._pollTimer);
            this._pollTimer = null;
        }
        if (this._lingerTimer !== null) {
            GLib.source_remove(this._lingerTimer);
            this._lingerTimer = null;
        }
        // GNOME 51 keeps a destroyed panel button in memory, even an empty one. It must not
        // keep these with it: the screen lock destroys one every time.
        this._monitor = null;
        this._rows = null;
    }

    /**
     * Draw what this monitor has to say.
     *
     * @param {Monitor} monitor
     */
    watch(monitor) {
        this._monitor = monitor;
        this._rows = this._buildMenu();
        this._settingsHandler = this._settings.connect('changed', (_settings, key) => {
            // A spin button writes on every step, so no setting reads the hardware: that
            // would cut the time between two polls into slivers a burst could hide in.
            if (key === 'poll-interval') this._armPollTimer();
            else this._redraw();
        });
    }

    // ── Menu ───────────────────────────────────────────────────────────────

    /** @returns {Map<string, ComponentItem>} */
    _buildMenu() {
        const rows = new Map();
        const notice = text => {
            const item = new PopupMenu.PopupMenuItem(text, {activate: false, hover: false});
            item.track_hover = false;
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
        this.menu.addAction('Settings', this._openPreferences);
        return rows;
    }

    // ── Polling ────────────────────────────────────────────────────────────

    /** (Re)start the poll timer at the configured interval. Does not poll. */
    _armPollTimer() {
        const intervalSeconds = this._settings.get_int('poll-interval');
        if (this._pollTimer !== null) GLib.source_remove(this._pollTimer);
        this._pollTimer = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, intervalSeconds,
            () => {
                // No answer in a whole interval: show that, not the last value.
                if (this._polling) this._monitor.stopWaiting();
                else this._refresh();
                return GLib.SOURCE_CONTINUE;
            });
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

    /** Poll the hardware and draw the result, one poll at a time. */
    async _refresh() {
        if (this._polling) return;
        this._polling = true;
        try {
            const readings = await this._monitor.read();
            if (this._cancellable.is_cancelled()) return;
            this._applyLinger();
            const snapshot = this._monitor.update(readings, this._thresholds());
            this._render(snapshot);
            this._notifyIfDue(snapshot);
        } catch (cause) {
            log.error('Poll failed:', cause);
        } finally {
            this._polling = false;
        }
    }

    /** Redraw the last poll under the current settings. */
    _redraw() {
        this._applyLinger();
        const snapshot = this._monitor.reassess(this._thresholds());
        if (snapshot !== null) this._render(snapshot);
    }

    // ── Rendering ──────────────────────────────────────────────────────────

    /** @param {import('./src/domain/monitor.js').Snapshot} snapshot */
    _render(snapshot) {
        this._panelClass = swapStyleClass(
            this._panel, this._panelClass, styleClassFor(snapshot.level));
        this._icon.gicon = isAlert(snapshot.level) ? this._warning : this._thermometer;
        this._label.text = panelLabel(snapshot, this._settings.get_boolean('show-temperature'));
        this._label.visible = this._label.text !== '';

        this.accessible_name = panelAccessibleName(snapshot);

        const note = lingerNote(snapshot);
        this._note.label.text = note;
        this._note.visible = note !== '';

        for (const component of snapshot.components)
            this._rows.get(component.id).update(component);

        // The container is the slot in the panel, which a theme can give a width of its own.
        // Never hide it under an open menu: someone is reading that.
        this.container.visible = this.menu.isOpen || !snapshot.nominal
            || !this._settings.get_boolean('hide-when-nominal');
        this._scheduleLingerExpiry(snapshot.lingerUntilMs);
    }

    /**
     * This extension's own notification source. The shell destroys it with its last
     * notification, so the reference has to go too.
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
        const intervalMs = this._settings.get_boolean('notify-on-throttle')
            ? this._settings.get_int('notify-interval') * 60_000 : null;
        if (this._notificationGate.admits(snapshot, Date.now(), intervalMs)) this._notify(snapshot);
    }

    /** @param {import('./src/domain/monitor.js').Snapshot} snapshot */
    _notify(snapshot) {
        const source = this._source();
        const {title, body} = throttleNotification(snapshot);

        // Not transient, unlike `Main.notify()`: a missed banner should still be in
        // the message list, until it is dismissed or the screen locks. An earlier one is
        // updated, as the shell does for an application that replaces its own.
        const [earlier] = source.notifications;
        if (earlier) {
            // Only a change to false asks for a banner, and one missed during Do Not Disturb
            // is still false. The same text again would keep the old time.
            earlier.acknowledged = true;
            earlier.set({title, body, datetime: GLib.DateTime.new_now_local(), acknowledged: false});
        } else {
            source.addNotification(new MessageTray.Notification({source, title, body}));
        }
    }

    /**
     * The panel stays red for a while after the last confirmed event. That window
     * can close between two polls, so wake up once at the end of it.
     *
     * @param {number|null} lingerUntilMs
     */
    _scheduleLingerExpiry(lingerUntilMs) {
        if (lingerUntilMs === this._lingerDeadline) return;
        this._lingerDeadline = lingerUntilMs;

        if (this._lingerTimer !== null) {
            GLib.source_remove(this._lingerTimer);
            this._lingerTimer = null;
        }
        if (lingerUntilMs === null) return;

        const remaining = Math.max(0, Math.ceil(lingerUntilMs - monotonicNowMs()));
        this._lingerTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, remaining, () => {
            this._lingerTimer = null;
            this._lingerDeadline = null;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Withdraw our notifications. Not part of `stop()`, which also runs while the
     * shell itself is exiting, when the message tray's other listeners are gone.
     */
    clearNotifications() {
        this._notificationSource?.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
    }
});

export default class ThermalThrottleMonitorExtension extends Extension {
    enable() {
        this._indicator = new ThermalIndicator(this.getSettings(), {
            thermometer: Gio.FileIcon.new(
                this.dir.get_child('icons').get_child('ttm-thermometer-symbolic.svg')),
            openPreferences: () => this.openPreferences(),
        });
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._indicator.start().catch(cause => log.error('Could not start:', cause));
    }

    disable() {
        this._indicator.clearNotifications();
        this._indicator.destroy();
        this._indicator = null;
    }
}
