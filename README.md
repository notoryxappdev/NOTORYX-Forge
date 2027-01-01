<p align="center"><img src="docs/images/header.png" alt="NOTORYX Forge" width="900"></p>

# NOTORYX Forge

Offline radio programmer and firmware flasher for **Meshtastic** and **MeshCore** radios.

Plug a radio in over USB (or reach it over Wi-Fi) and read, edit and write every setting with no internet, no account and no cloud. Each change is listed for review before anything is written, and the radio is read back afterwards to prove it kept the new settings.

Downloads: https://github.com/notoryxappdev/NOTORYX-Forge-Releases

<p align="center"><img src="docs/screenshots/02-program.png" alt="Editing a Meshtastic radio: changed fields show their old values" width="900"></p>

## What it does

- **Read, review, write, verify.** Forge reads every setting and saves a snapshot first. Changed fields show their old values, the review lists exactly what will change, the write goes in one transaction, and Forge reads the radio back and reports whether it matches.
- **Nothing gets lost.** Hidden values such as the Wi-Fi password and the radio's private key go back untouched, and settings newer than Forge knows about survive the round trip.
- **Meshtastic and MeshCore.** Every Meshtastic setting and channel, edited from the radio's own field descriptions. MeshCore companion, repeater and room-server settings, channels and keys, with the MeshCore project's suggested radio settings built in.
- **Team kits.** Give a whole team one kit: names (Tech1, Tech2, …), shared channels with fresh AES keys, and common radio settings. Forge writes and checks one radio at a time. Each radio keeps its own device keys; only channel keys are shared. Kits can be saved to a file and reused. Works for Meshtastic and MeshCore.
- **Firmware ready offline.** Installers carry the official Meshtastic Beta and MeshCore release firmware for every supported board, with a checksum for every file. The same firmware pack can be imported from a USB stick.
- **NOTORYX FHSS (experimental).** A separate firmware pack adds MeshCore with frequency hopping as a third firmware choice. It is never mixed with the official firmware, and an update never switches a radio from one to the other. See `docs/frequency-hopping.md`.
- **ESP32 flashing.** Update (keeps settings) or Full install over USB, with checksum, chip and flash-size checks before anything is written. nRF52 boards get a Copy to board button when they are in update mode.
- **Back up, install and restore in one go.** For a radio on USB, Forge reads it, saves its identity (keys) and settings to a passphrase-locked file you choose, opens that file again to check it, installs the firmware, puts everything back, then reads the radio and lists what was restored and what wasn't. It won't install if the backup doesn't check out. If a radio won't give up its keys, Forge says so first and asks. If something fails part-way, the file is still there and **Restore from backup** finishes the job.
- **Warns before keys are lost.** A full install, or a write that replaces a radio's keys, breaks direct messages for everyone who has the old key. Forge says so, offers a backup, and needs your OK to go on without one. Backing up or restoring over Wi-Fi sends the private key across the network unencrypted, so Forge says that too and waits for your OK; use USB when you can.
- **Offline web flasher.** One HTML file that installs a firmware `.bin` you choose on an ESP32 board, from Chrome or Edge, with no internet. It has its own chip, flash-size and checksum checks. Tested against a simulated board only; not yet on real hardware.
- **Several radios at once.** Each USB radio gets its own connection; switch between them from the top bar.
- **Snapshots.** Every read and every write is saved on your computer, never uploaded.
- **Looks for any light.** BLACKOUT (default), Forge, Daylight, and two night looks (Red night and Night-vision safe) with a brightness dimmer. Ctrl/Cmd+Shift+N switches the night look on and off.
- **Bluetooth (experimental).** Finding and connecting work; pairing with a PIN doesn't finish on every computer yet. USB is the reliable way to program a radio.
- Mac (Intel and Apple Silicon), Windows, Linux and Raspberry Pi.

## Screenshots

All screenshots use the built-in demo radio with example data.

| | |
|---|---|
| <img src="docs/screenshots/01-radios.png" alt="Radios: USB, Wi-Fi and Bluetooth"><br>Find radios on USB, Wi-Fi or Bluetooth | <img src="docs/screenshots/03-review.png" alt="Review before writing"><br>Review exactly what will change |
| <img src="docs/screenshots/04-verified.png" alt="Read back after the write"><br>Read back after every write | <img src="docs/screenshots/05-team-kit.png" alt="Team kit"><br>Team kit for several radios |
| <img src="docs/screenshots/06-esp32-flash.png" alt="ESP32 flashing"><br>ESP32 flashing with chip and flash checks | <img src="docs/screenshots/07-meshcore.png" alt="MeshCore repeater settings"><br>MeshCore repeater settings |
| <img src="docs/screenshots/08-snapshots.png" alt="Snapshots"><br>Snapshots kept on this computer | |

## Status

Early test builds. Checked on real hardware over USB:

- **Meshtastic (firmware 2.7.26):** reading every setting, writing in one transaction, the radio restarting, and the read-back matching with nothing else changed; a team kit write and a full restore afterwards.
- **Heltec V3 (ESP32-S3):** Full install and Update of Meshtastic from the app, and firmware for a bigger board refused with nothing written.
- **MeshCore companion 1.18.0 on a Heltec V3:** reading every setting and channel, writing and reading back, a MeshCore team kit, and restoring the original settings.

Not yet checked: backing up, installing and restoring in one go, and restoring a radio's identity from a backup (both tested against simulated radios only), Bluetooth pairing, MeshCore repeater and room-server firmware on a radio, Wi-Fi/TCP radios, UF2 flashing from the app, other ESP32 chips, the offline web flasher, and every platform's installer on real machines.

## Building

Needs Node.js and Rust (see `rust-version` in `src-tauri/Cargo.toml`).

```bash
npm ci
npm run tauri dev
```

`npm run dev` runs the interface alone in a browser with a demo radio. `npm run build:flasher` makes the offline web flasher in `dist-flasher/`. `npm test` and `cargo test --manifest-path src-tauri/Cargo.toml` run the tests. Release builds run in GitHub Actions; signing is described in `docs/SIGNING.md`.

<!-- disclaimer:start -->
## Disclaimer

### Radio use and FCC rules

NOTORYX Forge is software that controls a radio. It doesn't certify a transmitter, grant a license or decide whether a setting is legal. You are responsible for what your radio transmits. Before you transmit, check your exact radio, antenna, firmware, settings and region against the manufacturer's instructions and the rules that apply to you. Forge can change a radio's frequency, power and firmware. A suggested setting, a region or a team kit in Forge is not proof of compliance, and a device's equipment authorization may not cover it with different firmware.

- **United States, license-free use (FCC Part 15):** check the equipment authorization for your device and follow its conditions on antenna, power, installation and RF exposure. Being inside 902–928 MHz doesn't make every radio, antenna, power level, bandwidth or operating mode legal. Part 15 devices must not cause harmful interference and must accept any they receive. If the FCC tells you to stop because of harmful interference, stop until it is fixed.
- **Amateur radio (FCC Part 97):** if you operate under amateur rules instead, you need the right license and must follow the rules on bands, station identification and permitted traffic. Messages encoded to obscure their meaning are restricted, so don't assume that mesh encryption is allowed on amateur bands.
- **Outside the United States:** follow your own regulator. Frequencies, power, antenna limits, permitted modes and duty-cycle limits differ, so don't copy settings from another country without checking.
- **Frequency hopping:** turning hopping on, or passing a rule check in the software, doesn't make a radio compliant. The checks are estimates, not a certification.

Official references: [FCC equipment authorization search](https://apps.fcc.gov/oetcf/eas/reports/GenericSearch.cfm), [47 CFR § 15.5 (Part 15 conditions)](https://www.ecfr.gov/current/title-47/section-15.5), [§ 15.203 (antennas)](https://www.ecfr.gov/current/title-47/section-15.203), [§ 15.247 (spread-spectrum and digitally modulated devices)](https://www.ecfr.gov/current/title-47/section-15.247) and [§ 97.113 (prohibited amateur transmissions)](https://www.ecfr.gov/current/title-47/section-97.113). This is general information, not legal advice or a ruling on your equipment.

### Privacy and limits

- **Flashing can go wrong.** Writing firmware or settings can erase a radio, replace its keys or leave it unable to start. Back up first, use the right file for your exact board, and attach the antenna before you power it on.
- **Protect keys and kits.** Snapshots, backups and team kits can hold private keys, channel keys and Wi-Fi passwords. Keep them private and never attach one to an issue. Backing up or restoring over Wi-Fi sends the private key unencrypted, so use USB when you can.
- **Testing is limited.** These are early test builds. Backing up, installing and restoring in one go, and restoring a radio's identity, have only been tested against simulated radios.
- **Not for emergencies or life safety.** Delivery and range are never guaranteed. Carry another way to call for help, such as a phone, a satellite messenger or a locator beacon.
<!-- disclaimer:end -->

## License

GPL-3.0-only. Forge uses the Meshtastic protobuf definitions (GPL-3.0). The offline web flasher bundles esptool-js (Apache-2.0), esp-flasher-stub (Apache-2.0 or MIT), pako (MIT and Zlib) and atob-lite (MIT); their notices are inside the file. Bundled firmware keeps its own licence: Meshtastic firmware is GPL-3.0, MeshCore firmware is MIT; see `LICENSES/` in each firmware pack for source links. NOTORYX Forge isn't made by or affiliated with Meshtastic or MeshCore. Meshtastic® is a registered trademark of Meshtastic LLC.
