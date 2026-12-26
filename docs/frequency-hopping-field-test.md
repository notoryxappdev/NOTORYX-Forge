# Frequency hopping: first test on real radios

Nothing in Forge or the NOTORYX apps has been tried against a hopping radio
yet. This is the shortest test that shows whether it works. It takes two or
three radios, a USB cable and about an hour. Write down what the radio
answers at each step: the exact text matters more than pass or fail.

## Before you start

- Use boards you can reflash over USB. A hopping radio and a fixed-frequency
  radio can't hear each other.
- Put experimental MeshCore firmware with hopping support on one companion
  radio and one repeater at least.
- Note the firmware commit, the board names and the app versions.

## 1. The radio's own commands

On each radio's console, before any app:

| Step | Command | Expect |
|---|---|---|
| 1 | `get fhss` | `> <plan> off` |
| 2 | `set fhss 50,1,902.000,928.000,125.000,7,5` | `OK - FHSS …` |
| 3 | `get fhss` on both radios after 20 seconds | the plan, then `auto locked slot=… hz=…` |
| 4 | Send a message each way | it arrives |
| 5 | `set fhss off` | `OK - FHSS …`, and fixed-frequency messages work again |

If step 3 never says `locked`, stop and note what it says instead.

## 2. Forge

1. Connect a radio over USB. The Radio section should show a Frequency
   hopping panel. On a radio without hopping firmware it should not.
2. Switch hopping on, pick the 50-channel US plan and write. Read the radio
   back: the panel should show the same plan.
3. Enter a plan the radio will refuse, such as 300 channels (the firmware
   allows 128). Forge should show the radio's own reason, and the radio
   should not be left hopping on a plan you didn't choose.
4. Change the frequency and the plan in one write. Forge turns hopping off,
   writes the radio settings, then turns hopping on. The radio should end up
   hopping on the new plan.
5. Make a team kit with the plan and write it to two radios, repeater first.
   Open Fleet: both should show as hopping on the same plan.

## 3. The phone apps

In NOTORYX Core, Core Independent, PRO or Kids, connected to a hopping
companion radio:

1. Open the Frequency hopping screen. It should show the radio's plan and
   whether it is locked.
2. Pick a different plan and apply it. The screen should show the
   new plan within a few seconds.
3. Turn hopping off, then on again.
4. Connect to a radio without hopping firmware. The screen should explain
   that the radio can't hop, with no error.

## 4. Baselines worth recording

With two radios a fixed distance apart, on the same spreading factor and
bandwidth, hopping off and then on:

- how many of 50 messages arrive, and how long each takes
- the signal strength and noise the radios report
- how long a radio takes to lock after it is switched on
- the longest message that still arrives (hopping frames must fit a 400 ms
  slot)

## What to send back

The firmware commit, boards, app versions, and for anything unexpected the
command sent and the radio's exact answer. A reply the apps didn't
understand is the most useful thing to find.
