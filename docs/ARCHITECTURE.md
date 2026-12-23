# Architecture

A GNOME Shell extension is an awkward thing to test: it runs inside the
compositor, it talks to a kernel interface that only exists on the right
silicon, and a thrown exception takes the user's desktop with it. This codebase
is arranged so that almost none of it needs any of that to be verified.

## The dependency rule

Everything points inwards. An inner layer never knows what is outside it.

```
                    ┌──────────────────────────────────────────┐
                    │  extension.js · prefs.js                 │  GNOME Shell
                    │  St widgets, GLib timers, GSettings      │  adapters
                    └────────────────┬─────────────────────────┘
                                     │
                    ┌────────────────▼─────────────────────────┐
                    │  src/presentation.js                     │  wording,
                    │  state names, CSS classes, panel text    │  a11y
                    └────────────────┬─────────────────────────┘
                                     │
                    ┌────────────────▼─────────────────────────┐
                    │  src/domain/                             │
                    │    confidence.js  the vocabulary         │  the rules
                    │    thresholds.js  the temperature pair   │
                    │    cpu · gpu · npu   assessment rules    │
                    │    monitor.js     the Monitor aggregate  │
                    │    notifications.js  when to send one    │
                    │    discovery.js   registry → components  │
                    └────────────────▲─────────────────────────┘
                                     │ Sysfs port (injected)
                    ┌────────────────┴─────────────────────────┐
                    │  src/hardware/   driver adapters         │  kernel
                    │  src/sysfs/      port + Gio adapter      │  adapters
                    └──────────────────────────────────────────┘
```

In practice:

- **Nothing under `src/` imports `extension.js` or `prefs.js`.** They are the
  outermost layer, and both hold something an inner one would like — the live
  `Gio.Settings`, the preferences window. Reaching for either would invert
  the arrow and put St or Adw in the import graph of a module the Node suite
  loads directly.

- **`src/domain/` and `src/presentation.js` never import `gi://`.** They run
  under plain Node, so the rules and every user-visible string are covered by
  ordinary unit tests.
- **`src/hardware/` never imports `gi://` either.** Each adapter receives a
  Sysfs port and asks it for text, integers and listings. Tests hand it an
  in-memory tree (`test/helpers/fake-sysfs.js`) and describe a machine.
- **`src/sysfs/gio.js` is the only module in the read path that touches the
  GJS runtime.** It is small, it is boring, and it is tested under a real GJS
  interpreter (`test/gjs/sysfs-gio.gjs.js`). `test/gjs/stack.gjs.js` additionally
  walks the pure layers on that engine and confirms it accepts both entry
  points, because Node accepting the syntax does not prove SpiderMonkey will.
- **`extension.js` holds no decisions.** What is left in it, widgets, timers and
  teardown, runs in a real headless GNOME Shell under `make test-shell`.

Each module is also refused the imports it has no business making, not only the
runtime ones: `src/presentation.js` may read the domain vocabulary and nothing
below it, and `src/sysfs/port.js` and `src/log.js` are leaves — every layer is
written against the port and may call the log, so neither may depend on a layer
in turn.

`eslint.config.js` encodes all of this as `no-restricted-imports` groups, so a
violation fails `make lint` rather than waiting for a reviewer. `make pack` then
re-checks it against the built zip via `tools/check-package.mjs`, which also
proves every module the entry points import actually made it into the archive —
the file list in the Makefile is maintained by hand, and lint and tests both run
against the working tree rather than the artifact.

## The pieces

| Module | Responsibility |
|---|---|
| `src/domain/confidence.js` | The confidence vocabulary, its severity order, and what counts as nominal or as throttling. |
| `src/domain/thresholds.js` | The warning/critical pair as a value object: ordered at construction, and the only place a temperature is compared against them. |
| `src/domain/cpu.js`, `gpu.js`, `gpu-temperature.js`, `npu.js` | One `assess(reading, previous, context) → Verdict` per hardware class. Pure functions over plain data. Two GPU rules, because a driver that publishes reason registers and one that publishes temperatures and trip points are answering different questions. |
| `src/domain/temperature.js` | Headroom below a trip point, per channel, each against its own, and the verdict that follows from it: the worse of what the hardware says and what the user asked to be told, worded so it names which of the two spoke. The one thermal judgement that belongs to no particular silicon, so the CPU and AMD GPU rules share it rather than each keeping a copy. |
| `src/domain/monitor.js` | The `Monitor` aggregate. Reads every component, shares the CPU package temperature between rules, picks the worst level, holds the throttle linger, and detects the notification edge. Produces one `Snapshot`. |
| `src/domain/notifications.js` | Which poll deserves a notification: one per stretch of throttling, and at most one per interval. |
| `src/domain/discovery.js` | Turns the driver registry into components, tolerating a driver that fails and refusing duplicate ids. |
| `src/sysfs/port.js` | The port contract, strict integer parsing, and the natural ordering guarantee. |
| `src/sysfs/gio.js` | The production port, built on Gio. Asynchronous, cancellable, and never rejects. |
| `src/hardware/*.js` | Discovery and reading for one kernel driver. Owns sysfs paths and nothing else. |
| `src/hardware/hwmon.js` | The hwmon layout the CPU and AMD GPU backends share: find a device by driver name, pair a `tempN_label` with the attributes beside it, convert millidegrees. Knows no chip. |
| `src/hardware/index.js` | The registry: `DRIVERS` and `CATEGORY_WARNINGS`. |
| `src/presentation.js` | State names, CSS class names, the panel label, the accessible names, popup rows, the linger note, the notification's title and body. |
| `src/log.js` | The only module allowed to write to the journal. |
| `extension.js` | Wires the above together, owns the St widgets and the GLib timers, and draws `Snapshot`s. |
| `prefs.js` | Binds each settings key to a row. Holds no state. |

## A poll, end to end

1. `extension.js`'s timer fires.
2. `Monitor.read()` calls `read()` on every component at once. Each one reaches
   sysfs through the injected port, off the shell's thread; a failure is caught and
   isolated to that component. Then `extension.js` builds a `Thresholds` from the two
   GSettings integers, or takes `NO_THRESHOLDS` while custom temperatures are off, and
   `Monitor.update()` does the rest, synchronously.
3. Any component offering a `temperatureC` projection contributes the CPU
   package temperature. The first non-null wins; it becomes
   `context.packageTempC`, together with that same component's
   `throttlePointC` — both from one sensor or neither, since a temperature from
   one channel and a trip point from another describe no hardware.
4. Every component's `assess()` runs against that shared context and the reading
   from the *previous* poll — the window advances only after all of them have
   seen it, so no rule can observe a half-advanced state.
5. The worst level wins. A confirmed throttle sets a linger deadline on a
   monotonic clock, so brief bursts stay visible (30 seconds by default).
6. `extension.js` renders the `Snapshot` and schedules a one-shot timer for the
   linger deadline, so the panel clears promptly rather than at the next poll.

A settings change does **not** repeat that walk. `Monitor.reassess()` re-answers
the last poll's readings against the new thresholds and touches none of the
poll's state: not the delta window, not the notification edge. It never opens the
linger, though it closes one that has expired, and follows a change of its length.
A spin button writes on every step, and polling for each would read all of sysfs
inside the compositor and chop the throttle-delta window into slivers a burst
could hide between. Changing the poll interval re-arms the timer and does not
poll either.

## Design decisions worth knowing

**Measurement and preference are different things.** When no counter has moved,
the CPU rule has two inputs and keeps them apart: the headroom below this part's
own trip point (`tempN_crit` — TjMax on `coretemp`, the HTC trip on `k10temp`),
which is a measurement, and the user's two temperature settings, which are a
preference. The measurement is taken on every channel the driver publishes —
the package sensor and each core's — against that channel's own trip point, and
the tightest answers; the preference is compared against the package alone,
because it is a statement about the number on the panel. Both produce a level,
the worse wins, and the wording attributes a level the hardware did not ask for
to the person who did.

**Confidence is the ubiquitous language.** The project exists because a
temperature is not a throttle. Only the hardware itself earns `CONFIRMED`:
the CPU's thermal (TCC) event counters, or an Intel GPU driver's
throttle reason flags. See `src/domain/cpu.js` for why the kernel's
`THERM_STATUS_PROCHOT` is not the PROCHOT# pin.
Everything else caps at `HIGH`. The NPU, which publishes no throttle signal at
all, is pinned to `LOW` whenever it is running — see `src/domain/npu.js`.

**Verdicts carry their own wording, with one deliberate exception.** A stricter
reading of DDD would have the rules emit structured facts and a formatter turn
them into sentences. For `summary` and `detail` there is one presentation of the
data and no localisation, so that indirection would buy nothing and cost a
formatter per verdict shape. `src/presentation.js` owns the presentation
*technology* — state names, CSS class names — and the rules own their
sentences.

The exception is `throttlingCount`: a number, not a rendered " (3)", because it is
written one way on the panel and spoken another by a screen reader. When a fact has
two audiences, the rule states it and presentation says it, twice.

**The aggregate owns its collaborator contracts.** `Component`, `Context` and
`Verdict` are typedef'd in `src/domain/monitor.js` rather than in a module of
their own, so every rule refers to the aggregate for its own signature. That
looks backwards and is not: they describe what the `Monitor` requires of a
component and hands to a rule, and the party that states a requirement is the
one that owns it. `Snapshot` is its output and belongs there for the ordinary
reason. Nothing imports across at runtime — these are types — so there is no
cycle to break, only a direction to keep straight.

**The context is a value, not a mutable bag.** Components expose an optional
`temperatureC(reading)` projection, and the Monitor builds the context from it.
Nothing mutates anything it does not own.

**Nothing in the read path throws or rejects.** The port answers `null` and `[]`;
the adapters return readings full of `null`; the rules answer `UNKNOWN`. The Monitor
catches anyway, because contracts get broken.

**Reading is asynchronous, deciding is not.** An attribute can take a lock or wait
for the hardware, and the shell draws every frame on the thread that would wait with
it. So `Monitor.read()` is a promise and `Monitor.update()` a plain function: no
decision can be interrupted halfway. `extension.js` runs one poll at a time, and asks
its `Gio.Cancellable` before it touches a widget, because a lock screen can disable
the extension during a read. The gain is that a slow file holds up nobody. The price is
processor time: on a Core Ultra 7 268V a poll takes about 12 ms of it instead of 3. It
has a lower priority than drawing, which halves how long a frame waits for it: a median
of 4 ms instead of 8, over 100 polls on a busy machine. A shell that draws without pause
does not starve it: with 24 of every 25 ms spent on drawing, the slowest of 12 polls took
0.7 s.

## Quality requirements

Each has a measure, and a check that fails when the measure is missed.

| Quality | Situation | Required | Checked by |
|---|---|---|---|
| Correctness | A sensor is hot but nothing throttled | Never *Throttled*: only a hardware report gives that | `make test`, with every line and branch of `src/` covered except `gio.js`, which `make test-gjs` runs; `make mutate`, where every planted defect must be caught; `make test-shell` for what is drawn |
| Responsiveness | A driver takes long to answer, or the shell has a frame to draw | The shell's thread never waits for a file, and drawing goes first | `make lint` refuses the synchronous file calls of Gio and GLib; `make test-gjs` |
| Fault tolerance | A backend fails, or a file is missing or holds nonsense | Only that component shows *No data* | `test/backends.test.js`, for every backend; `test/domain/monitor.test.js` |
| Freshness | A driver stops answering | *No data* within two update intervals, never the old value; one read left waiting, not one per poll | `test/domain/monitor.test.js`, `make test-shell` |
| Clean exit | The extension is disabled, also during a read | No widget, timer, signal or notification left, and nothing drawn afterwards | `make test-shell` |
| Efficiency | A poll | No backend reads a file twice, no more files than now, no two polls at once | `test/backends.test.js`, `test/integration.test.js`, `make test-shell` |
| Power | The GPU is asleep | It stays asleep, at start-up too | `test/hardware/`, which lists every file read |
| Accessibility | Keyboard, screen reader, large text, right-to-left, light or dark | Every row reachable and spoken as a sentence; contrast at least 4.5:1 for text and 3:1 for outlines; no state shown by colour alone | `make test-shell`, `test/presentation.test.js` |
| Compatibility | Any GNOME version in `metadata.json` | Every shell and preferences check passes | `make test-matrix` |
| Security | Any | No root, no subprocess, no network, no dependency shipped | `make lint`, where every import has to be on a list; `make pack` |
| Extensibility | A new backend | A rule, an adapter and an entry in the registry | `test/backends.test.js` runs the example in `CONTRIBUTING.md` |

## Adding hardware support

See [CONTRIBUTING.md](../CONTRIBUTING.md#adding-hardware-support).
