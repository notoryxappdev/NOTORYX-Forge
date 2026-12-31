# Frequency hopping (FHSS) with Forge

Forge can read, set and roll out frequency hopping on MeshCore radios whose
firmware supports it. A hopping radio moves between channels on a shared
schedule instead of staying on one frequency.

Hopping needs NOTORYX FHSS, an experimental MeshCore build with hopping
support. Radios on other firmware show no hopping setting.

## Installing NOTORYX FHSS

The firmware comes as its own pack, separate from the official firmware.

1. On the Firmware tab, choose **Import pack…** and pick the NOTORYX FHSS pack.
2. Choose **NOTORYX FHSS** next to Meshtastic and MeshCore, find the board and
   install it. Boards marked **Not tried yet** have a build that hasn't been run
   on a real radio of that kind.
3. A radio that has never hopped stays on its normal frequency until you turn
   hopping on.

Updates never cross over: a radio on NOTORYX FHSS is only offered newer
NOTORYX FHSS, and any other radio is only offered the official release. To go
back, turn hopping off, then install MeshCore from the same tab.

`tools/build_fhss_pack.py` makes the pack from a folder of builds.

## Hopping key

From version 3.3 a radio can sign its hopping beacons with a key, and then only
follows radios with the same key. It doesn't encrypt messages. The key box is on
the radio's page under Frequency hopping. A radio never shows its key again, only
a short check code, so Forge can't put the key in backups or team kits. Keep your
own copy, and set the key again after a full install.

## The standard plan

Use one plan across a mesh. Radios on different plans can't hear each other.

| | Plan text | Channels | Spacing | Full cycle |
| --- | --- | --- | --- | --- |
| **US-50** (recommended) | `50,1,902.000,928.000,125.000,7,5` | 50 | 520 kHz | 20 s |
| US-64 (firmware default) | `64,1,902.000,928.000,125.000,7,5` | 64 | 406.25 kHz | 25.6 s |

Both use 902–928 MHz, 125 kHz bandwidth, SF7, coding rate 4/5, order seed 1
and even spacing. US-50 is the smallest plan that meets the US channel count
for this bandwidth, so radios find each other soonest.

## Moving a mesh to hopping

A hopping radio and a fixed-frequency radio can't hear each other, so a mesh
moves together.

1. **Check the fleet.** The Fleet page shows which radios are hopping, on
   which plan, which can hop but are still fixed, and which can't hop with
   their firmware.
2. **Update firmware** on the radios that can't hop, or accept that they stay
   behind.
3. **Build a team kit** with a hopping plan (Team kit → MeshCore → Frequency
   hopping).
4. **Write the kit.** Forge writes repeaters and room servers first, then
   companion radios. It names any radio the kit would leave behind.
5. **Read the fleet again** to confirm every radio is on the same plan.

Hopping can't be changed over the mesh: the radio would move away before
Forge could check it. Do it over USB, Bluetooth or the network.

## What Forge checks, and what it doesn't

Forge refuses plans the firmware would refuse (channel count, range, seeds).
It also flags plans that fall outside the US 902–928 MHz hopping rules
(47 CFR 15.247): range, channel count, bandwidth, channel spacing, spacing
seed, and packets that take 0.4 s or longer to send. Those flags are advice. Forge
still writes the plan.

The rule measures a signal 20 dB below its peak, where LoRa is wider than its
bandwidth setting. Forge takes it as 1.22 times the setting, an estimate for
SF7, not a measurement. So it flags 500 kHz, which is over the 500 kHz limit,
and channels closer together than the signal is wide.

Packet times include the preamble the firmware sends: 32 symbols up to SF8 and
16 from SF9. `src/fhss.vectors.json` holds the firmware's own answers for a set
of plans, and the tests compare Forge with them. After a firmware change,
`tools/build_hop_vectors.mjs` makes the file again.

Forge is not a compliance check. Whether a radio is legal to operate depends
on its firmware and hardware:

- The firmware has to keep to the time limit on each channel and refuse plans
  outside the rules. NOTORYX FHSS has a switch for that, off by default:
  `set fhss.rules fcc` turns it on, `set fhss.rules off` turns it off.
- Bandwidth, power and emissions are measured in a test lab.
- Certification belongs to the hardware maker.
