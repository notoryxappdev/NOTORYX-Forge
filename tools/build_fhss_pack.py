#!/usr/bin/env python3
"""Build the NOTORYX FHSS firmware pack for Forge.

This pack is separate from the official one: it holds only the experimental
NOTORYX frequency hopping build of MeshCore, and Forge lists it as its own
firmware choice.

    python3 tools/build_fhss_pack.py --builds DIR --license FILE --out notoryx-fhss-pack.zip

DIR has one folder per board, with ble/, usb/ and repeater/ inside, each
holding firmware.uf2 (nRF52) or firmware.bin and firmware-merged.bin (ESP32).
Some boards also have usb-screen/, the USB build that starts on the hopping page.
Every file is checked for the right version before it goes in.

The zip keeps its files under notoryx-fhss/ instead of firmware/, so a Forge
from before this pack existed refuses it rather than showing it in place of
the official firmware.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

VERSION = "1.19.0-fhss3.4"
EDITION = "notoryx-fhss"
ROLES = {"ble": ("companion", "companion_radio_ble"), "usb": ("companion", "companion_radio_usb"), "repeater": ("repeater", "repeater")}
# The USB build that starts on the hopping page. Its variant ends like the USB one's, so Forge
# offers both to a USB radio and asks once which it should have. Its version has a suffix.
SCREEN, SCREEN_SUFFIX = "usb-screen", "-ui1"
SCREEN_ROLE = ("companion", "hopping_screen_companion_radio_usb")
SCREEN_HOPPED = {"Heltec_t096", "heltec_tracker_v2", "heltec_v4", "RAK_4631"}  # boards whose hopping screen build has hopped on a real radio

# build name: (chip, name shown, names the radio may report, has hopped on a real radio)
BOARDS = {
    "Heltec_t096": ("nrf52840", "Heltec T096", ["Heltec T096"], True),
    "Heltec_t114": ("nrf52840", "Heltec T114", ["Heltec T114"], False),
    "Heltec_v2": ("esp32", "Heltec V2", ["Heltec V2"], False),
    "Heltec_v3": ("esp32s3", "Heltec V3", ["Heltec V3"], True),
    "heltec_v4": ("esp32s3", "Heltec V4", ["Heltec V4 OLED", "Heltec V4.3 OLED"], True),
    "heltec_v4_r8": ("esp32s3", "Heltec V4 R8 OLED", ["Heltec V4 R8 OLED"], False),
    "heltec_tracker_v2": ("esp32s3", "Heltec Wireless Tracker V2", ["Heltec Tracker V2"], True),
    "LilyGo_T-Echo": ("nrf52840", "LilyGo T-Echo", ["LilyGo T-Echo"], False),
    "LilyGo_TDeck": ("esp32s3", "LilyGo T-Deck", ["LilyGo T-Deck"], False),
    "LilyGo_TLora_V2_1_1_6": ("esp32", "LilyGo T-LoRa V2.1-1.6", ["LILYGO T-LoRa V2.1-1.6"], False),
    "ProMicro": ("nrf52840", "ProMicro DIY", ["ProMicro DIY"], False),
    "RAK_3112": ("esp32s3", "RAK3112", ["RAK 3112"], True),
    "RAK_3401": ("nrf52840", "RAK3401", ["RAK 3401"], False),
    "RAK_4631": ("nrf52840", "RAK4631", ["RAK 4631"], True),
    "RAK_WisMesh_Tag": ("nrf52840", "RAK WisMesh Tag", ["RAK WisMesh Tag"], False),
    "SenseCap_Solar": ("nrf52840", "Seeed SenseCAP Solar", ["Seeed SenseCap Solar"], False),
    "t1000e": ("nrf52840", "Seeed SenseCAP T1000-E", ["Seeed Tracker T1000-E"], True),
    "ThinkNode_M1": ("nrf52840", "Elecrow ThinkNode M1", ["Elecrow ThinkNode-M1"], False),
    "ThinkNode_M5": ("esp32s3", "Elecrow ThinkNode M5", ["Elecrow ThinkNode M5"], False),
    # These two report the same name but need different power settings, so Forge asks which one it is.
    "WioTrackerL1": ("nrf52840", "Seeed Wio Tracker L1", ["Seeed Wio Tracker L1"], False),
    "WioTrackerL1-1W": ("nrf52840", "Seeed Wio Tracker L1 Pro 1W", ["Seeed Wio Tracker L1"], False),
    "Xiao_nrf52": ("nrf52840", "Seeed XIAO nRF52", ["Seeed Xiao-nrf52"], False),
    "Xiao_S3_WIO": ("esp32s3", "Seeed XIAO S3 WIO", ["Xiao S3 WIO"], False),
}


def payload(data: bytes, name: str) -> bytes:
    """The program inside a file: a UF2's blocks joined up, or the file itself."""
    if not name.endswith(".uf2"):
        return data
    out = b""
    for i in range(0, len(data), 512):
        magic, _, _, _, size = struct.unpack("<5I", data[i:i + 20])
        if magic != 0x0A324655 or size > 476:
            sys.exit(f"{name} isn't a valid UF2 file")
        out += data[i + 32:i + 32 + size]
    return out


def collect(builds: Path, version: str) -> tuple[dict[str, bytes], list[dict]]:
    files: dict[str, bytes] = {}
    targets = []
    found = {p.name for p in builds.iterdir() if p.is_dir() and p.name != "logs"}
    if found - set(BOARDS):
        sys.exit(f"Boards this tool doesn't know: {', '.join(sorted(found - set(BOARDS)))}")
    for board in sorted(found, key=str.lower):
        chip, name, reports, hopped = BOARDS[board]
        want = [("firmware.uf2", "uf2")] if chip == "nrf52840" else [("firmware.bin", "app"), ("firmware-merged.bin", "merged")]
        for folder, (role, variant) in {**ROLES, SCREEN: SCREEN_ROLE}.items():
            screen = folder == SCREEN
            build_version = version + (SCREEN_SUFFIX if screen else "")
            if not (builds / board / folder).is_dir():
                if screen:
                    continue
                print(f"  no {folder} build for {board}")
                continue
            entry = {"board": board, "name": name, "reports": reports, "hopped": board in SCREEN_HOPPED if screen else hopped, "platform": chip, "role": role, "variant": variant, "files": []}
            for src, part in want:
                p = builds / board / folder / src
                if not p.is_file():
                    sys.exit(f"Missing {p}")
                data = p.read_bytes()
                body = payload(data, src)
                if f"v{build_version}".encode() + b"\0" not in body:
                    sys.exit(f"{p} isn't version {build_version}")
                if not any(r.encode() in body for r in reports):
                    sys.exit(f"{p} doesn't name its board as {' or '.join(reports)}")
                rel = f"meshcore/{version}/{role}/{board}_{variant}-v{build_version}{'-merged' if part == 'merged' else ''}{p.suffix}"
                files[rel] = data
                entry["files"].append({"file": rel, "part": part, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})
            targets.append(entry)
    return files, targets


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--builds", required=True, type=Path)
    ap.add_argument("--license", required=True, type=Path, help="MeshCore's MIT license file")
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--version", default=VERSION)
    args = ap.parse_args()
    files, targets = collect(args.builds, args.version)
    manifest = {
        "format": 1,
        "name": "NOTORYX FHSS firmware pack",
        "edition": EDITION,
        "created": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "id": f"{EDITION}-{args.version}",
        # "meshcore" is the language these radios speak; the edition keeps the pack apart.
        "systems": [{
            "system": "meshcore", "channel": "experimental", "version": args.version, "license": "MIT",
            "source_url": "https://github.com/meshcore-dev/MeshCore", "targets": targets,
        }],
    }
    files["manifest.json"] = json.dumps(manifest, indent=1).encode()
    files["LICENSES/MeshCore-MIT.txt"] = args.license.read_bytes()
    files["LICENSES/SOURCE.md"] = (
        f"# NOTORYX FHSS {args.version}\n\n"
        "Experimental firmware: MeshCore changed by NOTORYX to add frequency hopping. It is not an official MeshCore release,\n"
        "and NOTORYX isn't made by or affiliated with MeshCore.\n\n"
        "MeshCore is MIT licensed; see MeshCore-MIT.txt. Its source: https://github.com/meshcore-dev/MeshCore\n"
        "The source with the hopping changes: https://github.com/notoryxappdev/NOTORYX-FHSS-Firmware\n"
    ).encode()
    with zipfile.ZipFile(args.out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for rel, data in sorted(files.items()):
            z.writestr(f"{EDITION}/{rel}", data)
    print(f"{args.out}: {len(targets)} builds for {len({t['board'] for t in targets})} boards, {args.out.stat().st_size / 1048576:.0f} MB")


if __name__ == "__main__":
    main()
