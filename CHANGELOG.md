# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to integer extension versions as required by
extensions.gnome.org.

## [1] — unreleased

First release, for GNOME Shell 46 to 51.

### Added

- A panel indicator that separates throttling from heat. A filled red pill means a
  hardware counter recorded a throttle; an outline means a temperature or a driver
  flag suggests one.
- A popup with one row per component: its state, its reading, and the reason.
- Headroom measured against each sensor's own throttle point, not a fixed
  temperature.
- Support for Intel CPUs (`coretemp`, `thermal_throttle`), GPUs (`xe`, `i915`) and
  NPUs (`intel_vpu`).
- Experimental support for AMD CPUs (`k10temp`) and GPUs (`amdgpu`).
- Notifications when throttling begins, off by default, with a minimum interval.
- Settings for custom warning temperatures, the update interval, how long
  throttling stays visible, hiding the temperature or the whole indicator, and a
  reset that can be undone.
- Keyboard and screen-reader access to every row of the popup.

### Known limitations

- AMD support has not been tried on the hardware.
- CPU throttling has been observed on one machine, an Intel Core Ultra 7 268V. GPU
  throttling has not been observed yet.
- GNOME Shell 51 is tested; 46 to 50 are supported according to their source.
- English only.
