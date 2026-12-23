# Checking on real hardware

The test suite checks the rules against the kernel source and against described
machines. This is how to check them against yours. Part A needs a clone and `gjs`;
part B needs an installed extension and a logout.

## A. Without installing

```bash
git clone https://github.com/gheylen/gnome-thermal-monitor
cd gnome-thermal-monitor
gjs -m test/gjs/smoke.gjs.js
```

This reads the real `/sys` and prints what the panel would show. Compare it with
what you know is in the machine:

- **Every component is listed.** A Core Ultra laptop has a CPU, one GPU section per
  engine, and an NPU. The `no <category>` lines name what was not found.
- **The CPU line names a plausible throttle point**, such as `18°C below the
  throttle point (100°C)`. The number in brackets is TjMax, less any
  offset that the maker set.
- **An Intel GPU shows two plausible clocks**, such as `1900 / 2050 MHz`, or
  `0 / 2050 MHz` when idle. A suspended one shows none. A `?` means a path did not
  resolve.
- **An AMD GPU shows a temperature**, with its channel named `edge`, `junction` or
  `mem`. This has never run on the hardware, so read it with suspicion. Under a load that
  makes the GPU slow down, `Thermal limit:` should name what holds it back, and should be
  gone at idle.

Then load the machine until it throttles, for example with
`stress-ng --cpu $(nproc)`, and run it again. An Intel CPU should reach
`Throttled` with a count of cores. Compare that with the counters themselves:

```bash
grep . /sys/devices/system/cpu/cpu*/thermal_throttle/core_throttle_count
```

## B. Installed

`make test-shell` already covers enabling, drawing, hiding, notifications and
teardown in a headless shell. What is left needs a person:

- **The panel** reads well beside your other indicators and in your theme.
- **A notification** from a real throttle appears, and is still in the message list
  after its banner has gone.
- **Settings** opens from the popup, and a changed value takes effect at once.
- **With Orca running**, the panel button and each popup row are announced as a
  sentence.

## Report it

[Open an issue](https://github.com/gheylen/gnome-thermal-monitor/issues/new/choose)
with the output from part A, whether it looks right or wrong. A right one adds a row
to [the list of tested machines](HOW-IT-DECIDES.md#tested-on). A wrong one becomes a
fixture and a failing test.
