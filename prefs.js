// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// Preferences adapter — rendered inside the GNOME Extensions application.
//
// Every row binds straight to its GSettings key and takes its limits from the
// schema, so this file holds no state and no numbers of its own.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class ThermalThrottleMonitorPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const indicator = this._group(page, 'Indicator');
        indicator.add(this._switchRow(settings, 'show-temperature',
            'Show Temperature', 'Off shows only the icon'));
        indicator.add(this._switchRow(settings, 'hide-when-nominal',
            'Hide When Nominal', 'Appear only when something is warm, hot or throttled'));
        indicator.add(this._spinRow(settings, 'linger-seconds',
            'Keep Showing Throttling', 'Seconds to stay red afterwards, so a short burst is not missed'));

        const alerts = this._group(page, 'Alerts',
            'Warnings follow the throttle point of your own hardware, where it publishes one.');
        const notify = this._expanderRow(settings, 'notify-on-throttle',
            'Notifications', 'Send one when the hardware reports throttling (Intel only)');
        notify.add_row(this._spinRow(settings, 'notify-interval',
            'Minimum Interval', 'Minutes between notifications'));
        alerts.add(notify);

        const custom = this._expanderRow(settings, 'custom-temperatures',
            'Custom Temperatures', 'Also warn at temperatures you choose');
        const warm = this._spinRow(settings, 'temp-warn', 'Warm',
            'Temperature in °C, shown with an amber outline');
        const hot = this._spinRow(settings, 'temp-crit', 'Hot',
            'Temperature in °C, shown with an orange outline');
        custom.add_row(warm);
        custom.add_row(hot);
        this._keepOrdered(warm, hot);
        alerts.add(custom);

        const advanced = this._group(page, 'Advanced');
        advanced.add(this._spinRow(settings, 'poll-interval',
            'Update Interval', 'Seconds between hardware checks'));
        advanced.add(this._resetRow(settings, window));
    }

    _group(page, title, description = '') {
        const group = new Adw.PreferencesGroup({title, description});
        page.add(group);
        return group;
    }

    _switchRow(settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    /** A switch that reveals the settings it governs. */
    _expanderRow(settings, key, title, subtitle) {
        const row = new Adw.ExpanderRow({title, subtitle, show_enable_switch: true});
        settings.bind(key, row, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _spinRow(settings, key, title, subtitle) {
        const [, [lower, upper]] =
            settings.settings_schema.get_key(key).get_range().recursiveUnpack();
        const row = new Adw.SpinRow({
            title,
            subtitle,
            adjustment: new Gtk.Adjustment({
                lower,
                upper,
                step_increment: 1,
                page_increment: 5,
                value: settings.get_int(key),
            }),
        });
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    /** Resets at once and offers to undo it, rather than asking first. */
    _resetRow(settings, window) {
        const button = new Gtk.Button({label: 'Reset', valign: Gtk.Align.CENTER});
        button.connect('clicked', () => {
            const changed = settings.settings_schema.list_keys()
                .map(key => [key, settings.get_user_value(key)])
                .filter(([, value]) => value !== null);
            changed.forEach(([key]) => settings.reset(key));

            if (changed.length === 0) {
                window.add_toast(new Adw.Toast({title: 'Already at the defaults'}));
                return;
            }
            const toast = new Adw.Toast({title: 'Settings reset', button_label: 'Undo'});
            toast.connect('button-clicked', () =>
                changed.forEach(([key, value]) => settings.set_value(key, value)));
            window.add_toast(toast);
        });

        const row = new Adw.ActionRow({
            title: 'Reset to Defaults',
            activatable_widget: button,
        });
        row.add_suffix(button);
        return row;
    }

    /**
     * Keep the warm temperature at or below the hot one by moving whichever row
     * the user did not touch.  Each condition is false once the other has moved,
     * which is what stops the two from bouncing off each other.
     *
     * @param {Adw.SpinRow} warm
     * @param {Adw.SpinRow} hot
     */
    _keepOrdered(warm, hot) {
        warm.connect('notify::value', () => {
            if (warm.value > hot.value) hot.value = warm.value;
        });
        hot.connect('notify::value', () => {
            if (hot.value < warm.value) warm.value = hot.value;
        });
    }
}
