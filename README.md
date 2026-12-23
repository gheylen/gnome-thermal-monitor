# Thermal Throttle Monitor

[![CI](https://github.com/gheylen/gnome-thermal-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/gheylen/gnome-thermal-monitor/actions/workflows/ci.yml)
[![License: GPL v2 or later](https://img.shields.io/badge/License-GPL_v2+-blue.svg)](LICENSE)
![GNOME Shell 46–51](https://img.shields.io/badge/GNOME%20Shell-46–51-4A86CF?logo=gnome&logoColor=white)

A GNOME Shell extension that tells you when your CPU or GPU is *actually*
throttling. It reads what the hardware itself reports, instead of guessing from a
temperature. That works on Intel. On AMD it warns by temperature, and by the thermal
limits that newer Radeon GPUs report.

<img src="assets/screenshot.png" width="400" alt="The panel shows a red pill reading 95°C (2). The popup lists the CPU as Throttled, with two of eight cores throttled since the last check, and two GPU engines and the NPU as Idle.">

A CPU at 91 °C may be running at full speed, and one at 88 °C may not be: the
temperature at which a processor slows itself down ranges from 70 °C to 125 °C
between models. So this extension reports two separate things: whether the
hardware *did* throttle, and how many degrees are left before it will.

## What the panel shows

| Panel | State | Meaning |
|---|---|---|
| ![Filled red pill](assets/panel-throttled.png) | **Throttled** | The hardware reported that it throttled itself. The number in brackets is how many CPU cores. Stays up for a while afterwards, so a short burst is not missed. |
| ![Orange outline](assets/panel-hot.png) | **Hot** | A sensor is at its throttle point, an AMD GPU reports a thermal limit, or a custom temperature was reached. |
| ![Amber outline](assets/panel-warm.png) | **Warm** | Within 10 °C of the throttle point, above the maximum recommended for the CPU, or at a custom temperature. |
| ![Plain text](assets/panel-nominal.png) | **Nominal** | Nothing thermal to report. |
| | **Idle** | The component is powered down. |
| | **No data** | A sensor is missing or unreadable. |

In the panel only *Throttled* is filled, because the hardware itself reported
it. An outline is a warning. The temperature is that of the CPU package. Click
for the details of each component.

## Supported hardware

| Component | Driver | Can report *Throttled* | |
|---|---|---|---|
| Intel CPU | `coretemp`, `thermal_throttle` | Yes, per core and package, unless the firmware handles the thermal interrupt | |
| Intel GPU | `xe` | Yes, when the driver says that heat, or a signal from outside the chip, slowed it down | Tried, but not yet seen throttling |
| Intel GPU | `i915` | The same, on Gen 11 and later | Experimental |
| Intel NPU | `intel_vpu`, Linux 6.15 or later | No, the hardware does not publish it | |
| AMD CPU | `k10temp` | No, up to *Hot* | Experimental |
| AMD GPU | `amdgpu` | No, up to *Hot* | Experimental |

Parts you do not have are left out. *Experimental* means written from the kernel
source and not yet tried on the hardware; a
[report](https://github.com/gheylen/gnome-thermal-monitor/issues/new/choose) is
very welcome. NVIDIA is not supported: its driver publishes nothing that can be
read without running another program.

The extension needs no root access, runs no other programs, and uses no network.

## Install

Tested on GNOME Shell 46, 47, 48, 49, 50 and 51.

Not on extensions.gnome.org yet. Download the zip from the
[latest release](https://github.com/gheylen/gnome-thermal-monitor/releases/latest), then:

```bash
gnome-extensions install --force thermal-throttle-monitor@gheylen.github.io.shell-extension.zip
```

Log out and back in, then:

```bash
gnome-extensions enable thermal-throttle-monitor@gheylen.github.io
```

`gnome-extensions uninstall` with the same name removes it. To run it from source
instead, see [Contributing](CONTRIBUTING.md).

## Settings

Choose **Settings** in the popup, or use the Extensions app.

| Setting | Default | |
|---|---|---|
| Show Temperature | On | Turn off to show only the icon |
| Hide When Nominal | Off | Appear only when something is warm, hot or throttled |
| Keep Showing Throttling | 30 s | How long the panel stays red afterwards |
| Notifications | Off | Send one when throttling begins, at most every 10 minutes unless you change that. After unlocking the screen the next one comes at once. Intel only, because AMD hardware never reports *Throttled* |
| Custom Temperatures | Off | Also warn at CPU and AMD GPU temperatures you choose |
| Update Interval | 10 s | Time between hardware checks |

You should not need to change anything: warnings follow the throttle point of your
own hardware. **Reset** restores the defaults and can be undone. An AMD Zen CPU, or an
Intel CPU without `coretemp` loaded, publishes no throttle point, so a typical one is
assumed: *Warm* from 88 °C and *Hot* from 94 °C. Custom Temperatures replace these two.

While the screen is locked nothing is checked, and earlier notifications are removed.

## Troubleshooting

To see what the extension makes of your machine without installing it, run this
in a clone of this repository. It needs only `gjs`:

```bash
gjs -m test/gjs/smoke.gjs.js
```

| Problem | Try |
|---|---|
| CPU shows no data | `sudo modprobe coretemp` (Intel) or `sudo modprobe k10temp` (AMD), then lock and unlock the screen |
| No GPU section | `lspci -k` should list `xe`, `i915` or `amdgpu` as the driver in use |
| No NPU section | Needs Linux 6.15 or later, then `sudo modprobe intel_vpu`, and lock and unlock the screen |
| Anything else | `journalctl -b /usr/bin/gnome-shell \| grep ThermalThrottleMonitor` |

Still wrong? [Open an issue](https://github.com/gheylen/gnome-thermal-monitor/issues/new/choose)
with the output of `gjs -m test/gjs/smoke.gjs.js`.

## More

- [How it decides](docs/HOW-IT-DECIDES.md): which counters are read and what they prove
- [Contributing](CONTRIBUTING.md): development setup and adding hardware support
- [Architecture](docs/ARCHITECTURE.md)
- [Changelog](CHANGELOG.md)

## License

[GPL-2.0-or-later](LICENSE)
