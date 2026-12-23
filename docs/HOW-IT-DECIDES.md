# How it decides

What the extension reads, and why each reading earns the state it does. File
names refer to the Linux kernel source.

## CPU: Throttled

Intel CPUs publish these under
`/sys/devices/system/cpu/cpu*/thermal_throttle/`, written by the kernel's thermal
interrupt handler (`therm_throt.c`):

| Counter | Moves when | Used for |
|---|---|---|
| `core_throttle_count` | an interrupt finds a core throttling | how many cores throttled |
| `core_throttle_total_time_ms` | an episode ends | how long the worst core spent throttled |
| `package_throttle_count`, `package_throttle_total_time_ms` | the same, for the package as a whole | a trip that no single core reached |

Both the count and the time are needed. The count alone misses an episode that started
before the last check and has just ended. The time alone stays still during a
long episode and moves only once it is over.

Where the firmware handles that interrupt, Linux makes no counters
(`intel_init_thermal()`). The popup then says "this system does not report CPU
throttling", and the CPU stops at *Hot*.

These are counters, not a "throttling now" flag, so the popup says "since the
last check". The time is the sum of every episode that ended in that interval.
An episode that began earlier brings its whole length with it, so the time can be
longer than the interval.

An episode that outlasts both the interval and the time the panel stays red may move
no counter until it ends, so it is shown as *Hot* in the meantime. On the machine
below, the longest one took 116 ms for a core and 40 seconds for the package.

The kernel names the underlying bit `THERM_STATUS_PROCHOT`, but in Intel's manual
it is *Thermal Status*: the core reached the temperature at which its thermal
control circuit engages. The external PROCHOT# pin, which a voltage regulator can
pull for reasons unrelated to heat, is a different bit. Power limits have their
own counters, which are not read, because a power limit is not heat.

Cores are physical cores, grouped by the kernel's `core_cpus_list`, so two
threads of one core count once.

## CPU: Hot and Warm

When no counter moved, the popup shows the headroom: how far each sensor is below
its own throttle point. `coretemp` publishes that point (TjMax) as `tempN_crit`.
It computes the temperature by subtracting the sensor's reading from the same
number, so the difference is exact even where the kernel had to guess TjMax. The
exception is a CPU too cold to measure: up to Linux 7.3 it can read as being at its
throttle point.

A laptop maker or a tool can make the CPU throttle earlier than TjMax. `coretemp`
does not take that into account, so the extension reads the offset itself, from
`tcc_offset_degree_celsius`, and subtracts it. Where the kernel publishes no offset,
the throttle point shown is TjMax.

The package and every core are each measured against their own point, and the
closest one is reported. A single core can be hotter than the package sensor
shows. The panel shows the package temperature: of several sockets the one closest to
its limit, and on a CPU without a package sensor its closest core.

*Warm* starts 10 °C below the throttle point. The kernel draws the line in the
same place: `therm_throt.c` counts a throttle that begins further away, but
treats it as a spike and does not time it. On a CPU that publishes a recommended
maximum below its throttle point, passing that is also *Warm*.

Custom temperatures, off by default, are compared with the package temperature,
or on an AMD GPU with the sensor closest to its limit. The worse of the two
judgements wins, and the popup says when it was your setting that spoke.

## Intel GPU

The `xe` and `i915` drivers publish the reasons for which the GPU is being held
back. Any reason that is heat, of the GPU itself, its memory or its voltage regulator,
is *Throttled*, and the popup names it. So is PROCHOT, a signal from outside the chip
that forces it to slow down. Intel's manual says the same of the matching bits in
`MSR_GRAPHICS_PERF_LIMIT_REASONS`. Power and current limits do not count: a laptop GPU
sits at its power limit under almost any real load.

The clock shown is the one the GPU is running at, not the one requested of it. A
maximum lowered by software, for example by a battery-saving tool, is shown as
"Frequency limited" and stays *Nominal*.

A suspended GPU, Intel or AMD, is shown as *Idle* and not woken to be read.
One that is awake falls asleep after a time without use: five seconds on `amdgpu`, one
second on `xe`. An update interval as short as that can keep it awake. The default of
ten seconds does not.

## Intel NPU

The NPU publishes its clock and its busy time, and nothing about throttling.
Running below maximum is just as consistent with a light workload, so an active
NPU is never more than *Nominal*. If the CPU, which shares its package, is close to its
throttle point, the popup mentions that.

## AMD

`amdgpu` publishes a critical point for each sensor of a discrete GPU, and those are
judged like the CPU's headroom above. Most integrated ones publish none, so their
temperature is judged only by custom temperatures. On a card older than Vega that point is where it
shuts down, so the popup calls it the critical point and not the throttle point.
`k10temp` publishes one only on CPUs older than
Zen; on Zen there is no throttle point to measure against, so the CPU
counts as *Warm* from 88 °C and *Hot* from 94 °C unless you set your own, and the
popup says that this is an assumption.

A Radeon card since RDNA, and some integrated GPUs, also say which limits are holding them back,
in `gpu_metrics`. A thermal one is *Hot* and is named in the popup. It is not
*Throttled*, because nobody has compared it with a card that throttles yet, and one of
the flags is known to be wrong: RDNA3 cards set the hotspot one at idle, so that one is
ignored. AMD processors publish no throttle counter, so AMD hardware stops at *Hot*.

## Tested on

| Machine | Kernel, GNOME | Observed |
|---|---|---|
| Intel Core Ultra 7 268V (Lunar Lake) | 7.3.9, 51 | CPU core throttling reported, with core counts and times. In 150 checks these agreed with a separate, faster reading of the same counters. Both `xe` GPU engines and the NPU found and read. No GPU throttling seen. |

[Checking on real hardware](HARDWARE-CHECK.md) explains how to add yours.
