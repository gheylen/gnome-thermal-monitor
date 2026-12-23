# Backlog

Two lists: work worth doing, and decisions not to do something. Read the reasoning
before reopening one of the latter.

## Deferred work

### AMD hardware
`src/hardware/cpu-amd.js` and `src/hardware/gpu-amd.js` are written from the driver
source and have never run on the silicon. Their tests pin every assumption, so a
report from an owner turns into a failing test in one step. Until then both are
labelled experimental.

### GPU throttling
The `xe` paths have been read on a Core Ultra 7 268V, but no thermal reason has been
seen asserted on any GPU. `i915` has not been run on hardware at all.

### Older shells
`make test-shell` has run on GNOME Shell 51 only. The APIs the extension uses were
checked against the 46.0 source; 47 to 50 are inferred. 45 is not supported:
`MessageTray.Source` and `Notification` took positional arguments there.

### Screen readers
Every popup row is focusable and carries an accessible name, which
`make test-shell` asserts. What Orca says when it lands on one has not been heard.

### ARM SoCs
A `passive` trip in `/sys/class/thermal` is a real throttle point, so a backend is
possible. The obstacle is choosing zones: an ordinary laptop also registers them for
the wifi card, every NVMe device and more. It needs a list of which zone types are
the SoC, from someone with a board to check it on.

## Decisions, not debt

### No NVIDIA backend
`nouveau` publishes no throttle reason, and the proprietary driver's is behind a
library call or a subprocess, which this project does not do.

### The E-cores of one module throttle together
On a Core Ultra 7 268V the four efficiency cores share a cluster, and their counters
advance in lockstep, so one event there reads as "4 of 8 cores". That is reported as
it is: each core's own counter says so. Grouping by cluster would hide that and make "of 8"
wrong.

### English only, until someone offers a translation
`metadata.json` declares no `gettext-domain` and every user-visible string is an
English literal. This is a decision with a stated trigger rather than work
nobody has got to, and the trigger is a translator: shipping the machinery
before there is a `po` file to run through it buys nobody anything and puts an
indirection in front of every sentence this extension says.

What it would cost is knowable, so here it is rather than a shrug.

`extension.js` and `prefs.js` can import `gettext` directly, each from the
`resource://` module it already imports its base class from, so the panel chrome
and the preference rows are the easy half. `src/domain/` and
`src/presentation.js` cannot: the layering forbids them a `resource://` import,
and `eslint.config.js` enforces it.

So a translator has to be *injected*, the way the Sysfs port is. Every rule
already receives a `context`; a `t(msgid, …args)` on it, defaulting to an
identity function, would let `src/domain/` keep its own wording — gettext msgids
are English, so nothing moves — while the shell adapter supplies the real one.
Roughly twenty-five sites across `cpu.js`, `gpu.js`, `gpu-temperature.js`,
`npu.js`, `temperature.js` and `presentation.js`, each becoming a call with
positional arguments instead of a template literal, plus `ngettext` where a
count is involved ("1 of 8 cores" against "2 of 8"). Then a `po/` tree, an
`xgettext` step in the Makefile, and `gettext-domain` in the manifest.

The trap to avoid when it happens: with an identity translator every existing
string test passes whether or not a site was actually converted, so the suite
would certify a half-translated extension. The conversion needs a test that
injects a *marking* translator and asserts every user-visible string came back
marked — otherwise this is the "check that matches nothing" shape, three times
over.

The alternative design — rules emitting structured facts for a formatter in
`src/presentation.js` to word — is the stricter reading of DDD and is what
`docs/ARCHITECTURE.md` calls the seam to split along. It is also a great deal
more machinery, and injection gets the same result while leaving each rule's
sentence beside the reasoning that produced it.

### The i915 sections are named after kobjects, the xe ones after engine roles
`gpu-xe.js` resolves `gtidle/name` to `Render` or `Media/Codec`; i915 has no such
attribute, so its sections read `GPU — gt0` and `GPU — gt1`. On a Meteor Lake
i915 machine with a render GT and a standalone media GT, the user sees two
sections distinguished only by a kernel index. The mapping is knowable in
practice — gt0 is render, gt1 is media — but it is a convention, not something
the driver states, and this project does not present a guess as a fact.

### Every sysfs read is synchronous, on the compositor thread
`src/sysfs/gio.js` uses `load_contents`, `enumerate_children` and `query_info`
synchronously, so a `show` handler that takes a mutex or resumes a device does
so with GNOME Shell's main loop blocked behind it. Nothing read today is known
to be slow — the adapters were audited attribute by attribute for exactly this —
but the property is a standing constraint on every future backend rather than
something the port guarantees.

Gio's `*_async` variants would remove the constraint, at the cost of making
`read()` return a promise and therefore `Monitor.poll()` asynchronous, which
reaches the linger, the notification edge and the settings-change path. That is
a large change to make against a hypothetical. The cheaper half — a per-poll
budget, or refusing to read an attribute a backend has declared expensive — is
worth considering first if a slow attribute ever turns up.

### Polling continues while the session is idle but unlocked
The timer runs at the configured interval for as long as the extension is
enabled, so an unattended-but-unlocked laptop keeps reading sysfs every few
seconds for a panel nobody is looking at. The count scales with the machine:
three attributes per logical CPU, two per core temperature channel, and a
handful per GPU engine. On a Core Ultra 7 268V that is 65 reads per poll.

Not while *locked*, though: `metadata.json` declares no `session-modes`, so GNOME Shell
gives it the default `["user"]` and disables the extension when the session mode
becomes `unlock-dialog`. `disable()` destroys the indicator, whose `destroy`
handler clears both timers. Nothing polls behind a lock screen. That is a
property worth not losing: adding `unlock-dialog` to `session-modes` would turn
polling back on for a panel that is not on screen, and `test/release.test.js`
pins the absence.

For the idle case, pausing would be safe — every counter this extension reads is
cumulative, so a wider gap between polls loses no event, only delays noticing
one. It is not done because the lever is not a stable one: the idle monitor and
`Main.screenShield` are shell internals rather than documented extension API,
and their shape has moved between releases. The
saving left over, on an idle and unlocked machine, does not justify it.

### The thermal-zone fallback has no throttle point
A machine without `coretemp` falls back to the `x86_pkg_temp` thermal zone for
its temperature, and that path offers no TjMax: the zone's `trip_point_N_temp`
attributes are the *programmable* thermal thresholds the kernel arms for
interrupts, not the trip point the hardware throttles at. The rule degrades to
the user's settings alone, which is correct but blind. `MSR_IA32_TEMPERATURE_TARGET`
holds the value and nothing world-readable exposes it on that path.

### `tempN_crit_alarm` is a real signal with no timestamp
`coretemp` exposes `tempN_crit_alarm` as bit 5 of `IA32_THERM_STATUS` — the
*Critical Temperature Status Log*, which is the catastrophic threshold well above
TjMax, not TCC activation. It is a sticky log bit: once set it stays set until
something clears it, with no indication of when the event happened. Surfacing
"this machine has been in thermal emergency at some point since boot" is
arguably worth doing, but not as current state, and this extension has no way to
tell a reading from three days ago from one a second ago.

### The power-limit counters are deliberately not read
`therm_throt.c` also publishes `core_power_limit_count` and
`package_power_limit_count` where `X86_FEATURE_PLN` is present and
`int_pln_enable` was passed. They are not read, and this is a decision rather
than a gap: a power limit is not a thermal event, and the whole premise of this
project is refusing to present one as the other. The GPU rule makes the same
call about `throttle/status`, which is asserted under PL1 on nearly any real
workload. If they are ever surfaced it must be as their own thing, at a level
that cannot reach `CONFIRMED`.

### The poll interval is capped at 60 seconds
The CPU throttle counters are read as deltas between polls, so the interval is
the resolution of every "N cores throttled" answer. At an hour, a one-second
burst and an hour of sustained throttling are the same reading. (The linger
itself is safe at any interval — a one-shot timer draws the panel when the
window closes — but a number that coarse is not worth reporting.) The schema and
the preferences agree on 1–60 s; the schema is the enforcing authority.

### `hide-when-nominal` also hides on UNKNOWN
A machine with no readable sensors has nothing to report, so the setting hides
the indicator rather than showing a permanent `?°C`. The trade-off is that a
misconfiguration (an unloaded `coretemp`, say) looks the same as a healthy
machine. The startup warning in the journal is the intended way to notice that;
`CATEGORY_WARNINGS` in `src/hardware/index.js` fires once per missing category.

### The panel shows the CPU package temperature only
No current backend reads a GPU or NPU temperature, so the label falls back to
`?°C` when the CPU sensor is missing even though other components may be
reporting. Showing a GPU temperature in a slot labelled by a CPU-shaped rule
would be worse than showing nothing.

It stays the *package* sensor now that the rule also reads the per-core
channels. The panel is one number, and the package DTS is the one every other
tool means by "the CPU temperature"; a label that silently switched to whichever
core happened to be hottest would jump between sensors poll to poll. The core
that is closest to its own trip point is named in the popup instead, with its own
reading, so the line stands on its own beside a lower panel number. The two user
thresholds are compared against the package for the same reason: a preference is
a statement about the figure on screen.

### Both CPU drivers can theoretically discover at once
`cpu:intel` matches `coretemp` / `x86_pkg_temp`; `cpu:amd` matches `k10temp`.
No shipping machine exposes both. If one did, the ids stay distinct, so nothing
corrupts — the popup would simply show two sections titled "CPU", and the first
one discovered would supply the shared package temperature. Making the `cpu`
category exclusive would add a concept to the registry to solve a problem nobody
has.

### The distributable zip carries the schema source, not the compiled schema
`make pack` compiles the schema to validate it and then excludes
`gschemas.compiled` from the zip: extensions.gnome.org recompiles schemas
itself, and its review guidelines ask submissions not to carry files they do not
need in order to function. The `.gschema.xml` source is required and is
included. Installing straight from the zip by hand therefore needs one
`glib-compile-schemas` run; `make install` does it for you.

### A reassessment may close a linger window, though it opens none
`Monitor.reassess()` re-answers the last poll against new thresholds and is
otherwise forbidden from touching the state a poll advances — it must not
extend the linger, and it must not fire a notification. Closing an expired
window is the one exception, and it is deliberate.

Cleared only by a poll, the deadline would let a settings write between the window
running out and the next poll report `CONFIRMED` while a poll at that same instant
said `LOW`.

So expiry is decided where the deadline is read rather than where it is set,
which makes both paths agree by construction. The cost is that `reassess()` is
no longer a pure function of the last poll and the thresholds: called before and
after the deadline it answers differently, and the second call clears the field.
That is the truth about the clock rather than a side effect of the call, but it
is a real weakening of the method's contract and is written down here rather
than left for the next reader to find in a diff.

### The Sysfs port is a module-scope constant
`src/sysfs/gio.js` exports `gioSysfs` rather than a factory called from
`enable()`. The extension review guidelines forbid creating objects during
initialisation but explicitly permit "static data structures and instances of
built-in JavaScript objects" — this is a frozen record of three plain functions
holding no GObject and no resources, so it qualifies. A factory would be more
symmetrical with the composition root in `extension.js`; it would also be
ceremony for no gain.

### The xe throttle gate is reasoned, not observed
`src/domain/gpu.js` honours the thermal reason flags and `reason_prochot` only
when `throttle/status` is not explicitly `0`, so a latched reason bit cannot
produce `CONFIRMED` while the driver says nothing is throttling. That ordering
follows from the register names and from this project's rule about not
overstating, not from watching a real GT latch a bit. If an xe GPU is ever seen
setting a reason without setting status during a genuine throttle, this gate is
what would hide it — the popup would fall back to the frequency shape.

### GPU idle detection matches the C6 substring, not an exact state list
`src/hardware/gpu-xe.js` treats any `gtidle/idle_status` containing `c6` as
parked, which covers the render (`rc6`) and media (`mc6`) engines without
pinning the exact string set the driver emits. If the xe driver renames those
states, this degrades to "not idle" — a `LOW` verdict rather than `IDLE`, which
is wrong but not alarming. Pinning the exact set would need the kernel's own
list, which is not published as a stable sysfs ABI.
