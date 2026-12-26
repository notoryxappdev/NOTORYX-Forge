# Firmware patch: US rules switch for frequency hopping

`fhss-rules-switch.patch` is a proposed change to experimental MeshCore
firmware that has frequency hopping. It has not been sent to any firmware
project and is not in any firmware Forge installs. It is kept here so it
isn't lost.

It adds a switch, off by default, that keeps hopping inside the US
902–928 MHz hopping rules:

- `set fhss.rules fcc` turns the rules on. The radio then refuses plans
  outside 902–928 MHz, wider than 500 kHz, with fewer than 50 channels, with
  a spacing seed, or with channels closer than 1.6 times the bandwidth. It
  also drops any frame that would stay on one channel longer than 380 ms.
- `set fhss.rules off` turns them off, for bench tests and baselines.
- `get fhss.rules` answers `> fcc|off max=<bytes> plan=ok|<reason>`.

The switch is saved on the radio. It can't be turned on while the radio is
hopping on a plan that breaks the rules.

## Apply and test

The patch was made against commit `e321ab5` of the hopping firmware, and
still applies to `5db010b`. In a checkout of that firmware:

```sh
git apply /path/to/fhss-rules-switch.patch
python3 test/test_frequency_hopping.py
```

The host tests pass. The patch has never been built for a board or run on a
radio. Turning the switch on does not make a radio certified: bandwidth,
power and emissions are measured in a test lab, and certification belongs to
whoever sells the hardware.

MeshCore is MIT licensed; the patch is offered under the same licence.
