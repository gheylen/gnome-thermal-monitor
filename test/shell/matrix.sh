#!/bin/sh
# SPDX-FileCopyrightText: 2026 G Heylen
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Run the suites that need GNOME on every version that metadata.json claims, or on
# those named as arguments, each in its own Fedora container.
set -eu

cd "$(dirname "$0")/../.."
engine=$(command -v podman || command -v docker) || {
    echo "test-matrix needs podman or docker" >&2
    exit 1
}
[ $# -gt 0 ] || set -- $(node -p 'require("./metadata.json")["shell-version"].join(" ")')

log=$(mktemp)
trap 'rm -f "$log"' EXIT
failed=
for gnome in "$@"; do
    image=thermal-throttle-monitor-test:$gnome
    # Fedora 40 came with GNOME 46, and both move up by one every six months.
    "$engine" build --quiet --build-arg FEDORA=$((gnome - 6)) --tag "$image" \
        --file test/shell/Containerfile test/shell >/dev/null
    git ls-files -co --exclude-standard | tar -c -T - | "$engine" run --rm -i "$image" sh -c '
        tar -x && make test-gjs && make test-shell &&
        dbus-run-session xvfb-run -a make test-prefs' >"$log" 2>&1 || failed="$failed $gnome"
    # The version comes from the shell that ran, so a wrong image cannot pass for it.
    grep -q "^# shell on GNOME Shell $gnome\$" "$log" || failed="$failed $gnome"
    case " $failed " in
        *" $gnome "*) cat "$log" >&2; echo "GNOME $gnome: failed" ;;
        *) echo "GNOME $gnome: $(grep -c '^ok' "$log") checks passed" ;;
    esac
done
[ -z "$failed" ]
