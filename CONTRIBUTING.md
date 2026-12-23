# Contributing

Thanks for your interest in improving Thermal Throttle Monitor. Bug reports,
hardware backends, and documentation fixes are all welcome.

## Development setup

```bash
git clone https://github.com/gheylen/gnome-thermal-monitor
cd gnome-thermal-monitor
npm ci          # dev dependencies (ESLint and its parser)
make install    # compile the schema and symlink into the extensions directory
```

Then log out and back in — Wayland needs a full shell restart to load a new
extension — and enable it:

```bash
gnome-extensions enable thermal-throttle-monitor@gheylen.github.io
```

Requires Node 22.8 or later. `make test-gjs` and `make schema` additionally need
`gjs` and `glib-compile-schemas`, and `make pack` needs `zip` and `unzip`
(Debian/Ubuntu: `gjs libglib2.0-bin zip unzip`).

`.claude/hooks/session-start.sh` installs the npm packages, `gjs` and
`libglib2.0-bin` in a Claude Code on the web session, and does nothing on a local checkout.

## Before opening a pull request

```bash
make check       # the offline gate: lint, test, test-gjs, pins, pack
```

CI runs that gate, `make verify-pins` and `make test-prefs`, plus CodeQL and a
secret scan. Some checks need more than a
terminal, so run them when you touch what they cover:

```bash
make test-shell  # changed extension.js or the stylesheet; needs GNOME Shell
make test-matrix # the same on every supported GNOME version; needs podman or docker
make test-prefs  # changed prefs.js; needs GNOME and a display
make mutate      # changed a rule; takes a few minutes
make verify-pins # changed a GitHub Action; needs network
```

`make test-shell` runs the extension in a headless GNOME Shell that is isolated
from your session, and saves a screenshot of every state in `dist/shell/`. Look at
them. `make help` lists every target.

Match the existing style: four-space indent, single quotes, aligned object
literals. `.editorconfig` and `eslint.config.js` cover the mechanical parts.

## How the code is arranged

Read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) before making a structural
change. The short version: the rules (`src/domain/`) and the wording
(`src/presentation.js`) are pure and run under plain Node; the hardware adapters
(`src/hardware/`) receive a Sysfs port rather than reaching the kernel
themselves; only `src/sysfs/gio.js` touches `gi://`.

That layering is enforced by `no-restricted-imports` rules in
`eslint.config.js`, so a violation fails `make lint` rather than review.

## Adding hardware support

Supporting new silicon is a rule, an adapter, an entry in the registry and a test. The
example below calls the hardware `mine`: use the name of its driver instead. The
`Driver` and `Component` contracts are documented in `src/domain/discovery.js` and
`src/domain/monitor.js`.

**1. The rule**, pure and without I/O, in `src/domain/mine.js`:

```js
import {Confidence} from './confidence.js';
import {assessHeadroom, tightestSensor} from './temperature.js';

export function assessMine(reading, previous, {thresholds}) {
    if (!reading || reading.tempC === null)
        return {level: Confidence.UNKNOWN, summary: 'No data', detail: ''};

    const summary = `${reading.tempC}°C`;
    // Only a counter that moved proves that the hardware throttled.
    if (previous && previous.events !== null && reading.events > previous.events)
        return {level: Confidence.CONFIRMED, summary, detail: 'Throttled since the last check'};

    // Otherwise judge the distance to the hardware's own throttle point.
    const {level, clauses} =
        assessHeadroom(tightestSensor([reading]), reading.tempC, thresholds);
    return {level, summary, detail: clauses.join(' — ')};
}
```

**2. The adapter**, sysfs paths and nothing else, in `src/hardware/mine.js`:

```js
import {assessMine} from '../domain/mine.js';
import {degreesAt} from './hwmon.js';

const DEVICE = '/sys/devices/platform/mine';

export default {
    name: 'My Hardware',
    category: 'mycat',

    async discover(sysfs) {
        if (await sysfs.driverOf(DEVICE) !== 'mine') return [];
        return [{
            id: 'mycat:mine',
            title: 'My Hardware',
            read: async () => ({
                label: null,
                tempC: await degreesAt(sysfs, `${DEVICE}/temp1_input`),
                throttlePointC: await degreesAt(sysfs, `${DEVICE}/temp1_crit`),
                events: await sysfs.readInt(`${DEVICE}/throttle_count`),
            }),
            assess: assessMine,
        }];
    },
};
```

**3. The registry.** Import it in `src/hardware/index.js` and add it to `DRIVERS`. A new category
also gets an entry in `CATEGORY_WARNINGS`, unless the hardware is optional and its
absence is no fault.

**4. The tests.** Import the rule and the adapter, and cover every line and branch of
both: `make test` requires that. `fakeSysfs` describes a machine as a map of paths to
contents:

```js
const sysfs = fakeSysfs({
    links: {'/sys/devices/platform/mine/driver': '../../bus/platform/drivers/mine'},
    files: filesIn('/sys/devices/platform/mine',
        {temp1_input: 60_000, temp1_crit: 100_000, throttle_count: 0}),
});
```

Add your kernel driver's name to `KERNEL_DRIVERS` in `test/backends.test.js`. That
suite holds every registered backend to the contract: absent hardware yields
nothing, ids are well formed, and nothing throws on malformed sysfs. It also runs
the example above.

Take the paths and their meaning from the driver's source, not from this code or
its fixtures.

Principles to preserve:

- **Never reject from `discover()` or `read()`.** The Sysfs port answers `null`
  or `[]` on any failure; pass that through as missing data.
- **Do not forget `await`.** A promise is never `null` and always true, so a missing
  one reads as a real answer. `fakeSysfs` is asynchronous too, so a test that
  checks the value catches it.
- **Ask before you wake.** Reading some attributes resumes a sleeping device. Read
  what tells you that it is asleep first, and wait for the answer.
- **Be honest about confidence.** `CONFIRMED` means the hardware itself said so
  — the CPU's thermal (TCC) event counter, or a GPU's PROCHOT reason flag.
  Temperature caps at `HIGH`, frequency at `LOW`, and the NPU, which publishes
  neither a signal nor a temperature, never rises above `LOW`. Overstating
  certainty is the one bug this project cannot have, and that includes the
  words: the two signals above are named differently because they measure
  different things.
- **Give every component a globally unique id**, shaped
  `<category>:<driver>[:<index>]`. Discovery refuses duplicates.

## Tests

New logic needs tests, and writing them does not need the hardware:
`test/helpers/fake-sysfs.js` takes a plain `path → contents` map, so a machine
is a few lines of fixture. `test/hardware/gpu-xe.test.js` is a good model for a
multi-device backend, and `test/integration.test.js` drives a described laptop
through the real registry, Monitor and presentation — extend it when behaviour
changes shape.

Then break it on purpose. `make mutate` applies every defect in
`tools/mutants.json` and requires the suite to catch each one; add the mutant
that breaks your rule and watch it go red before trusting the test. A mutant
that survives is a gap, and one whose anchor no longer matches the source fails
the run too.

If you have hardware that is not in the
[list of tested machines](docs/HOW-IT-DECIDES.md#tested-on), the most useful thing
you can contribute is the output of `gjs -m test/gjs/smoke.gjs.js`. It reads your
machine's real `/sys` and prints the verdicts the panel would show.

Node cannot load `src/sysfs/gio.js`; its test lives in `test/gjs/` and runs
under `gjs`, alongside a test that walks the pure layers on that same engine —
Node accepting the syntax does not prove the shell will. Files there use the
`.gjs.js` suffix so the Node runner skips them.

## Reporting bugs

Please use the issue templates, and include your GNOME Shell version, CPU model,
and the startup log — the bug-report template lists the exact commands.

If you are reporting a wrong verdict, the popup detail line and the value of the
relevant sysfs file are what make it reproducible as a test.

## Supporting a new GNOME version

GNOME Shell does not load an extension whose `metadata.json` leaves out its
version, so every GNOME release needs a change here:

1. Add the version to `shell-version` in `metadata.json`, and to the badge and the
   tested versions in the README.
2. Run `make test-matrix`. On that version, also run `make test-shell` and look at the
   screenshots.
3. Release a new version.

## Releasing

1. Run `make mutate` and `make test-matrix`. On a machine with the hardware, make the
   pass in [docs/HARDWARE-CHECK.md](docs/HARDWARE-CHECK.md).
2. Set the integer `version` in `metadata.json`, the single source of truth.
3. Replace that version's `— unreleased` heading in `CHANGELOG.md` with the date.
4. Push a matching tag: `git tag v1 && git push origin v1`.

The release workflow refuses a tag that disagrees with `metadata.json` or a
changelog heading that is missing or still says "unreleased", then runs the gate
and publishes the zip.

## License

By contributing, you agree that your contributions are licensed under the
[GPL-2.0-or-later](LICENSE), the same license as the project.
