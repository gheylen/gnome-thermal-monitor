// SPDX-FileCopyrightText: 2026 G Heylen
// SPDX-License-Identifier: GPL-2.0-or-later

// `prefs.js`, loaded for real, against real libadwaita widgets.
//
// The Extensions application's own JavaScript ships as a GResource,
// `org.gnome.Shell.Extensions.src.gresource`,
// and `Gio.resources_register()` makes `resource:///org/gnome/Shell/Extensions/…`
// resolve in any GJS process. So the real module is imported here, not a copy of
// it, and `_keepOrdered` is driven through actual `Adw.SpinRow` objects emitting
// actual `notify::value`.
//
// It covers the two orderings `prefs.js` enforces and then the whole window:
// every row writes its key, stays in range, and can be reset and restored.
//
// Not part of `make check`, which must work offline and on a machine with no
// desktop at all: this needs GNOME Shell's data files installed and a display.
// `make test-prefs` runs it, and CI runs that in a job of its own. On a GNOME
// desktop both prerequisites are already there.

import System from 'system';
import Gio from 'gi://Gio';

// Registered before anything imports prefs.js, because that import is what
// resolves `resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js`.
const GRESOURCE_CANDIDATES = [
    '/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource',
    '/usr/local/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource',
];

let registered = null;
for (const path of GRESOURCE_CANDIDATES) {
    try {
        Gio.resources_register(Gio.Resource.load(path));
        registered = path;
        break;
    } catch {
        // Try the next; report properly below if none works.
    }
}

if (registered === null) {
    printerr('cannot find org.gnome.Shell.Extensions.src.gresource — install gnome-shell');
    printerr(`looked in: ${GRESOURCE_CANDIDATES.join(', ')}`);
    System.exit(1);
}

const GLib = (await import('gi://GLib')).default;
const Gtk = (await import('gi://Gtk?version=4.0')).default;
const Adw = (await import('gi://Adw')).default;
const GObject = (await import('gi://GObject')).default;

if (!Gtk.init_check()) {
    printerr('no display: run under `xvfb-run -a`, or from a graphical session');
    System.exit(1);
}

const {announce, check, equal, finish} = await import('../gjs/harness.js');
announce('prefs');
print(`#   Extensions resource: ${registered}`);

// Imported by absolute path from the working directory, which `make test-prefs`
// sets to the repository root — a relative specifier would resolve against this
// file and reach for `test/prefs/prefs.js`.
const {default: Preferences} =
    await import(`file://${GLib.get_current_dir()}/prefs.js`);

check('the real prefs.js imports under a GJS runtime', typeof Preferences === 'function');

/** A spin row shaped exactly as `_spinRow` builds one. */
const spinRow = value => new Adw.SpinRow({
    title: 'threshold',
    adjustment: new Gtk.Adjustment({
        lower: 50, upper: 125, step_increment: 1, page_increment: 5, value,
    }),
});

/**
 * Two ordered rows, with the real handler attached.
 *
 * `_keepOrdered` reads no state of its own, so it is called off the prototype —
 * constructing an `ExtensionPreferences` would need an extension context this
 * test has no business inventing.
 */
function ordered(warnC, critC) {
    const warn = spinRow(warnC);
    const critical = spinRow(critC);
    Preferences.prototype._keepOrdered(warn, critical);
    return {warn, critical};
}

// The behaviour, as `prefs.js` documents it: the row the user just edited keeps
// the value they typed, and the *other* row moves. That is the opposite of the
// domain's `Thresholds`, which sorts a stored pair of unknown provenance — and
// the difference is deliberate.
{
    const {warn, critical} = ordered(88, 94);
    warn.value = 99;
    equal('raising the warning pushes the critical up', critical.value, 99);
    equal('and the edited row keeps what was typed', warn.value, 99);
}

{
    const {warn, critical} = ordered(88, 94);
    critical.value = 60;
    equal('lowering the critical pulls the warning down', warn.value, 60);
    equal('and the edited row keeps what was typed', critical.value, 60);
}

// The condition in each handler is false once the other has moved, which is what
// stops the pair oscillating. If it did, this would not terminate.
{
    const {warn, critical} = ordered(88, 94);
    warn.value = 120;
    equal('the handlers settle rather than bouncing', critical.value, 120);
    equal('warning unchanged after settling', warn.value, 120);
}

// A move that does not cross the other value must leave it alone.
{
    const {warn, critical} = ordered(88, 94);
    warn.value = 90;
    equal('a warning below the critical moves nothing else', critical.value, 94);

    critical.value = 100;
    equal('a critical above the warning moves nothing else', warn.value, 90);
}

{
    const {warn} = ordered(88, 94);
    warn.value = 400;
    equal('a value above the range is clamped by the adjustment', warn.value, 125);
    warn.value = 0;
    equal('and one below it too', warn.value, 50);
}

// The whole window, as the Extensions application builds it.
{
    const source = Gio.SettingsSchemaSource.new_from_directory('schemas', null, false);
    const [id] = source.list_schemas(false)[0];
    const settings = new Gio.Settings({
        settings_schema: source.lookup(id, false),
        backend: Gio.memory_settings_backend_new(),
    });
    const toasts = [];
    class Window extends Adw.PreferencesWindow {
        static { GObject.registerClass(this); }
        add_toast(toast) { toasts.push(toast); }
    }
    const window = new Window();
    const preferences = Object.create(Preferences.prototype, {getSettings: {value: () => settings}});
    preferences.fillPreferencesWindow(window);

    /** @returns {Gtk.Widget[]} every widget below `widget`. */
    const below = widget => {
        const found = [];
        for (let child = widget.get_first_child(); child; child = child.get_next_sibling())
            found.push(child, ...below(child));
        return found;
    };
    const rows = below(window).filter(widget => widget instanceof Adw.PreferencesRow);
    const row = title => rows.find(candidate => candidate.title === title);

    row('Update Interval').value = 5;
    equal('a row writes its setting', settings.get_int('poll-interval'), 5);
    row('Update Interval').value = 9999;
    equal('and cannot leave the range of the schema', settings.get_int('poll-interval'), 60);
    row('Notifications').enable_expansion = true;
    equal('an expander is the switch', settings.get_boolean('notify-on-throttle'), true);

    row('Reset to Defaults').activatable_widget.emit('clicked');
    equal('reset restores a number', settings.get_int('poll-interval'), 10);
    equal('and a switch', settings.get_boolean('notify-on-throttle'), false);
    toasts[0].emit('button-clicked');
    equal('undo brings the number back', settings.get_int('poll-interval'), 60);
    equal('and the switch', settings.get_boolean('notify-on-throttle'), true);

    settings.settings_schema.list_keys().forEach(key => settings.reset(key));
    row('Reset to Defaults').activatable_widget.emit('clicked');
    equal('with nothing to reset there is nothing to undo', toasts[1].button_label, null);
}

finish('prefs');
