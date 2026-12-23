# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to integer extension versions as required by
extensions.gnome.org.

## [1] — 2026-12-23

First release, for GNOME Shell 46 to 51.

### Added

- A panel indicator that separates throttling from heat. A filled red pill means the
  hardware reported a throttle; an outline means a temperature or a driver
  flag suggests one.
- A popup with one row per component: its state, its reading, and the reason.
- Headroom measured against each sensor's own throttle point, not a fixed
  temperature, and against a lower one where the laptop maker set it.
- Support for Intel CPUs (`coretemp`, `thermal_throttle`), GPUs (`xe`) and
  NPUs (`intel_vpu`).
- Experimental support for Intel GPUs on `i915`, and for AMD CPUs (`k10temp`) and
  GPUs (`amdgpu`), including the thermal limits that newer Radeon cards report.
- Notifications when throttling begins, off by default, with a minimum interval.
- Settings for custom warning temperatures, the update interval, how long
  throttling stays visible, hiding the temperature or the whole indicator, and a
  reset that can be undone.
- Keyboard and screen-reader access to every row of the popup.

### Known limitations

- AMD support and the `i915` driver have not been tried on the hardware.
- CPU throttling has been observed on one machine, an Intel Core Ultra 7 268V. GPU
  throttling has not been observed yet.
- English only.
