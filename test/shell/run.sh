#!/bin/sh
# SPDX-FileCopyrightText: 2026 G Heylen
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Load the extension in a real, headless GNOME Shell and drive it.
#
# The shell gets its own home and runtime directory, and two private buses that
# start no services, one standing in for the system bus.  It can neither see nor
# touch the session of whoever runs this.  The probe extension beside this file
# does the checking, from inside the shell process, and leaves screenshots in
# dist/shell/.
set -eu

cd "$(dirname "$0")/../.."
root=$PWD
uuid=$(node -p 'require("./metadata.json").uuid')
probe=probe@thermal-throttle-monitor.test

for tool in gnome-shell dbus-daemon dbus-run-session gsettings glib-compile-schemas; do
    command -v "$tool" >/dev/null || { echo "test-shell needs $tool" >&2; exit 1; }
done

sandbox=$(mktemp -d)
bus_pid=
cleanup() {
    [ -z "$bus_pid" ] || kill "$bus_pid" 2>/dev/null || true
    rm -rf --one-file-system "$sandbox"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

extensions=$sandbox/data/gnome-shell/extensions
mkdir -p "$extensions/$uuid" "$extensions/$probe" "$sandbox/home" "$sandbox/config" \
    "$sandbox/cache" "$root/dist/shell"
mkdir -m 700 "$sandbox/run"
cp -r src schemas icons extension.js prefs.js stylesheet.css metadata.json "$extensions/$uuid/"
cp test/shell/probe/extension.js "$extensions/$probe/"
glib-compile-schemas "$extensions/$uuid/schemas"
# The probe claims whatever shell is running; the extension under test does not.
major=$(gnome-shell --version | sed 's/[^0-9]*\([0-9]*\).*/\1/')
printf '{"uuid":"%s","name":"probe","description":"probe","shell-version":["%s"]}\n' \
    "$probe" "$major" > "$extensions/$probe/metadata.json"

cat > "$sandbox/bus.conf" <<EOF
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=$sandbox/run</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
EOF

unset DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS
export HOME="$sandbox/home" XDG_CONFIG_HOME="$sandbox/config" XDG_DATA_HOME="$sandbox/data" \
    XDG_CACHE_HOME="$sandbox/cache" XDG_RUNTIME_DIR="$sandbox/run" GSETTINGS_BACKEND=keyfile \
    TTM_UUID="$uuid" TTM_SHOTS="$root/dist/shell"
dbus-daemon --config-file="$sandbox/bus.conf" --fork --print-address=3 --print-pid=4 \
    3>"$sandbox/bus" 4>"$sandbox/bus.pid"
bus_pid=$(cat "$sandbox/bus.pid")
DBUS_SYSTEM_BUS_ADDRESS=$(cat "$sandbox/bus")
export DBUS_SYSTEM_BUS_ADDRESS

gsettings set org.gnome.shell enabled-extensions "['$uuid', '$probe']"
gsettings set org.gnome.shell welcome-dialog-last-shown-version 999
# Without this GNOME 47 asks systemd-localed for a default, and crashes when it is absent.
gsettings set org.gnome.desktop.input-sources sources "[('xkb', 'us')]"
status=0
timeout 60 dbus-run-session --config-file="$sandbox/bus.conf" -- gnome-shell --headless --no-x11 \
    --virtual-monitor 1280x800 --wayland-display ttm-test >"$sandbox/log" 2>&1 || status=$?

echo "# shell on GNOME Shell $major"
sed -n 's/.*\[probe\] //p' "$sandbox/log"

# The shell reports an exception in a signal handler to its log and carries on,
# so the log is part of the result.
if grep -E 'JS ERROR|already disposed|ThermalThrottleMonitor.*(Failed|failed)' -A 8 "$sandbox/log" >&2; then
    echo 'not ok - the shell logged an error'
    exit 1
fi
if grep -q '\[probe\] not ok' "$sandbox/log"; then exit 1; fi
if ! grep -q '\[probe\] # all shell checks passed' "$sandbox/log"; then
    echo "not ok - the probe never finished (gnome-shell exited $status)"
    tail -30 "$sandbox/log" >&2
    exit 1
fi
