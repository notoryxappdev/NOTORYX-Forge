//! ESP32 flashing over USB serial, using the board's own layout from the
//! firmware pack (the offsets come from each board's partition table).
//!
//! Two ways to install:
//!  * Update: writes only the app, so the radio keeps its settings and keys.
//!  * Full install: erases the whole chip first, then writes everything.

use std::fs;
use std::path::Path;
use std::thread::sleep;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use espflash::connection::{Connection, ResetAfterOperation, ResetBeforeOperation};
use espflash::flasher::Flasher;
use espflash::image_format::Segment;
use espflash::target::{Chip, ProgressCallbacks};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serialport::SerialPort;

use crate::firmware::verify_file;

const BUTTONS: &str = "Hold the board's BOOT button (it may be marked USER or PRG), tap RESET (RST), then let go of BOOT.";
const BUTTON_WAIT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Update,
    Full,
}

/// One file written at one flash address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Step {
    pub file: String,
    pub sha256: String,
    pub size: u64,
    pub addr: u32,
    pub what: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EspPlan {
    pub chip: String,
    pub erase: bool,
    pub steps: Vec<Step>,
    /// Highest flash address written, so a board with too little flash is refused.
    pub needs_flash: u32,
}

/// Boards Forge won't flash over serial (they need steps Forge doesn't guide yet).
const NOT_SUPPORTED: &[&str] = &["rak11200"];

pub fn supported(board: &str) -> bool {
    !NOT_SUPPORTED.iter().any(|b| board.eq_ignore_ascii_case(b))
}

fn hex(s: &str) -> Result<u32> {
    u32::from_str_radix(s.trim().trim_start_matches("0x").trim_start_matches("0X"), 16).with_context(|| format!("bad offset {s}"))
}

/// Where a part goes. Boards name their partitions differently ("app0" or
/// "app", "app1" or "flashApp"), so they're matched by subtype, which is fixed.
fn part_offset(target: &Value, name: &str) -> Result<u32> {
    let subtype = match name {
        "app0" => "ota_0",
        "app1" => "ota_1",
        "spiffs" => "spiffs",
        other => other,
    };
    let p = target["partitions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["subtype"].as_str() == Some(subtype))
        .ok_or_else(|| anyhow!("The pack doesn't say where the {name} partition goes on this board"))?;
    hex(p["offset"].as_str().unwrap_or(""))
}

fn file_of<'a>(target: &'a Value, part: &str) -> Option<&'a Value> {
    target["files"].as_array()?.iter().find(|f| f["part"].as_str() == Some(part))
}

fn step(f: &Value, addr: u32, what: &str) -> Result<Step> {
    Ok(Step {
        file: f["file"].as_str().ok_or_else(|| anyhow!("file missing in pack"))?.into(),
        sha256: f["sha256"].as_str().ok_or_else(|| anyhow!("checksum missing in pack"))?.into(),
        size: f["size"].as_u64().unwrap_or(0),
        addr,
        what: what.into(),
    })
}

/// The chip a pack target is built for, from its platform name.
pub fn chip_for(platform: &str) -> Option<Chip> {
    match platform.to_ascii_lowercase().as_str() {
        "esp32" => Some(Chip::Esp32),
        "esp32s3" => Some(Chip::Esp32s3),
        "esp32c3" => Some(Chip::Esp32c3),
        "esp32c6" => Some(Chip::Esp32c6),
        _ => None,
    }
}

/// Work out exactly what gets written where. Pure: no radio involved.
///
/// `platform` is the target's chip family. MeshCore pack entries don't record
/// one, so for those it may be empty: the chip check is then skipped, but the
/// flash-size check still applies.
pub fn plan(system: &str, target: &Value, platform: &str, mode: Mode) -> Result<EspPlan> {
    let board = target["board"].as_str().unwrap_or("");
    if !supported(board) {
        bail!("Forge doesn't flash the {board} yet.");
    }
    let chip = if platform.is_empty() && system == "meshcore" {
        String::new()
    } else {
        chip_for(platform).ok_or_else(|| anyhow!("{platform} isn't an ESP32 board Forge can flash"))?.to_string()
    };
    let mut steps = Vec::new();
    match (system, mode) {
        ("meshtastic", Mode::Update) => {
            let f = file_of(target, "app0").ok_or_else(|| anyhow!("The pack has no update file for this board"))?;
            steps.push(step(f, part_offset(target, "app0")?, "Meshtastic app")?);
        }
        ("meshtastic", Mode::Full) => {
            let f = file_of(target, "factory").ok_or_else(|| anyhow!("The pack has no full-install file for this board"))?;
            steps.push(step(f, 0, "Meshtastic app and bootloader")?);
            if let Some(f) = file_of(target, "app1") {
                steps.push(step(f, part_offset(target, "app1")?, "Bluetooth and Wi-Fi updater")?);
            }
            if let Some(f) = file_of(target, "spiffs") {
                steps.push(step(f, part_offset(target, "spiffs")?, "File system")?);
            }
        }
        ("meshcore", Mode::Update) => {
            let f = file_of(target, "app").ok_or_else(|| anyhow!("The pack has no update file for this board"))?;
            steps.push(step(f, 0x10000, "MeshCore app")?);
        }
        ("meshcore", Mode::Full) => {
            let f = file_of(target, "merged").ok_or_else(|| anyhow!("The pack has no full-install file for this board"))?;
            steps.push(step(f, 0, "MeshCore app and bootloader")?);
        }
        _ => bail!("Unknown firmware system {system}"),
    }
    let needs_flash = steps.iter().map(|s| s.addr + s.size as u32).max().unwrap_or(0);
    Ok(EspPlan { chip, erase: mode == Mode::Full, steps, needs_flash })
}

#[derive(Debug, Clone, Serialize)]
pub struct EspProgress {
    pub stage: String,
    pub step: usize,
    pub steps: usize,
    pub done: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct EspResult {
    pub chip: String,
    pub flash_bytes: u32,
    pub mac: Option<String>,
    pub written: usize,
}

struct Progress<'a> {
    step: usize,
    steps: usize,
    total: usize,
    cb: &'a mut dyn FnMut(EspProgress),
}

impl ProgressCallbacks for Progress<'_> {
    fn init(&mut self, _addr: u32, total: usize) {
        // Called once per part, in order.
        self.step = (self.step + 1).min(self.steps);
        self.total = total;
        (self.cb)(EspProgress { stage: "writing".into(), step: self.step, steps: self.steps, done: 0, total });
    }
    fn update(&mut self, current: usize) {
        (self.cb)(EspProgress { stage: "writing".into(), step: self.step, steps: self.steps, done: current, total: self.total });
    }
    fn verifying(&mut self) {
        (self.cb)(EspProgress { stage: "checking".into(), step: self.step, steps: self.steps, done: self.total, total: self.total });
    }
    fn finish(&mut self, _skipped: bool) {}
}

const ESPRESSIF_VID: u16 = 0x303a;
/// The USB port built into the chip. The ESP32-S3's own bootloader always uses it.
const USB_JTAG_PID: u16 = 0x1001;

/// Every USB serial port, by name. macOS lists each twice; the cu.* one is the one to open.
fn usb_ports() -> Vec<(String, serialport::UsbPortInfo)> {
    serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !p.port_name.starts_with("/dev/tty."))
        .filter_map(|p| match p.port_type {
            serialport::SerialPortType::UsbPort(u) => Some((p.port_name, u)),
            _ => None,
        })
        .collect()
}

fn usb_info(port: &str) -> Option<serialport::UsbPortInfo> {
    usb_ports().into_iter().find(|(n, _)| n == port).map(|(_, u)| u)
}

/// The firmware runs this board's USB port, so the port disappears in update
/// mode and the bootloader opens another one.
fn firmware_usb(u: &serialport::UsbPortInfo) -> bool {
    u.vid == ESPRESSIF_VID && u.pid != USB_JTAG_PID
}

/// The bootloader port of the board that had `was`. Both use the chip's address
/// as the serial number, one with colons and one without. No match on the
/// serial number means no port: it could be someone else's board.
fn boot_port(ports: &[(String, serialport::UsbPortInfo)], was: &serialport::UsbPortInfo) -> Option<String> {
    let id = |u: &serialport::UsbPortInfo| u.serial_number.as_deref().unwrap_or("").replace(':', "").to_uppercase();
    let want = id(was);
    ports.iter().find(|(_, u)| !want.is_empty() && u.vid == ESPRESSIF_VID && u.pid == USB_JTAG_PID && id(u) == want).map(|(n, _)| n.clone())
}

/// Connect, and if the board can't be put in update mode over USB, ask for its
/// buttons (the "buttons" stage) and wait for its bootloader port.
fn connect_or_ask(port: &str, cb: &mut dyn FnMut(EspProgress)) -> Result<Flasher> {
    let was = usb_info(port).filter(firmware_usb);
    let failed = match connect(port, ResetAfterOperation::NoResetNoStub) {
        Ok(f) => return Ok(f),
        // A port another app holds open isn't something the buttons can fix.
        Err(e) if !e.to_string().contains("into update mode") => return Err(e),
        Err(e) => e,
    };
    let Some(was) = was.filter(|w| w.serial_number.as_deref().is_some_and(|s| !s.is_empty())) else { return Err(failed) };
    cb(EspProgress { stage: "buttons".into(), step: 0, steps: 0, done: 0, total: 0 });
    let until = Instant::now() + BUTTON_WAIT;
    while Instant::now() < until {
        if let Some(p) = boot_port(&usb_ports(), &was) {
            // Give the system a moment to finish setting the new port up.
            sleep(Duration::from_millis(700));
            cb(EspProgress { stage: "connecting".into(), step: 0, steps: 0, done: 0, total: 0 });
            return connect(&p, ResetAfterOperation::NoResetNoStub);
        }
        sleep(Duration::from_millis(300));
    }
    bail!("The board didn't go into update mode. {BUTTONS} Then try again. Nothing was written.")
}

/// Start the firmware. After the BOOT button was used, the usual restart lands
/// back in the bootloader; only a watchdog restart makes the chip look at the
/// button again.
fn restart(mut f: Flasher) -> Result<()> {
    let chip = f.chip();
    let pid = f.connection().usb_pid();
    if chip == Chip::Esp32s3 && pid == USB_JTAG_PID && chip.can_rtc_wdt_reset(f.connection()).unwrap_or(false) {
        return chip.rtc_wdt_reset(f.connection()).map_err(|e| anyhow!("{e}"));
    }
    // The same line changes as espflash's own hard reset.
    let mut s = f.into_connection().into_serial();
    sleep(Duration::from_millis(100));
    if pid == USB_JTAG_PID {
        s.write_data_terminal_ready(false)?;
        sleep(Duration::from_millis(100));
    }
    s.write_request_to_send(true)?;
    if pid == USB_JTAG_PID {
        s.write_data_terminal_ready(false)?;
        s.write_request_to_send(true)?;
    }
    sleep(Duration::from_millis(100));
    s.write_request_to_send(false)?;
    Ok(())
}

fn connect(port: &str, after: ResetAfterOperation) -> Result<Flasher> {
    let info = usb_info(port).unwrap_or(serialport::UsbPortInfo { vid: 0, pid: 0, serial_number: None, manufacturer: None, product: None });
    let serial = serialport::new(port, 115_200)
        .flow_control(serialport::FlowControl::None)
        .open_native()
        .with_context(|| format!("Couldn't open {port}. Is another app using it?"))?;
    let conn = Connection::new(serial, info, after, ResetBeforeOperation::DefaultReset, 115_200);
    Flasher::connect(conn, true, true, false, None, Some(460_800)).map_err(|e| {
        anyhow!(
            "Couldn't put the board on {port} into update mode ({e}). \
             {BUTTONS} Then try again."
        )
    })
}

/// Read-only: which chip is on the port and how much flash it has.
/// (Connecting restarts the board into its bootloader; it's restarted normally after.)
pub fn identify(port: &str) -> Result<EspResult> {
    let mut f = connect(port, ResetAfterOperation::HardReset)?;
    let info = f.device_info().map_err(|e| anyhow!("{e}"))?;
    let out = EspResult {
        chip: info.chip.to_string(),
        flash_bytes: info.flash_size.size(),
        mac: info.mac_address.map(|m| m.to_string()),
        written: 0,
    };
    let chip = f.chip();
    let _ = f.connection().reset_after(true, chip);
    Ok(out)
}

/// Copy the board's whole flash to a file (mode 0600), so it can be put back
/// exactly. Bench use: it holds the radio's keys.
pub fn backup(port: &str, out: &Path) -> Result<EspResult> {
    let mut f = connect(port, ResetAfterOperation::HardReset)?;
    let info = f.device_info().map_err(|e| anyhow!("{e}"))?;
    let size = info.flash_size.size();
    f.read_flash(0, size, 0x1000, 64, out.to_path_buf()).map_err(|e| anyhow!("Reading the flash failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(out, fs::Permissions::from_mode(0o600))?;
    }
    let chip = f.chip();
    let _ = f.connection().reset_after(true, chip);
    Ok(EspResult { chip: info.chip.to_string(), flash_bytes: size, mac: info.mac_address.map(|m| m.to_string()), written: 0 })
}

/// Write a whole-flash backup back at address 0.
pub fn restore(port: &str, image: &Path, cb: &mut dyn FnMut(EspProgress)) -> Result<EspResult> {
    let data = fs::read(image)?;
    let mut f = connect(port, ResetAfterOperation::HardReset)?;
    let info = f.device_info().map_err(|e| anyhow!("{e}"))?;
    if data.len() as u32 != info.flash_size.size() {
        bail!("That backup is {} bytes but the board's flash is {} bytes.", data.len(), info.flash_size.size());
    }
    let mut pr = Progress { step: 0, steps: 1, total: data.len(), cb };
    // This also restarts the board when it finishes.
    f.write_bins_to_flash(&[Segment::new(0, &data)], &mut pr).map_err(|e| anyhow!("Restore failed: {e}"))?;
    Ok(EspResult { chip: info.chip.to_string(), flash_bytes: info.flash_size.size(), mac: info.mac_address.map(|m| m.to_string()), written: 1 })
}

/// Check every file, connect, check the chip and flash size, then write.
pub fn flash(pack_root: &Path, port: &str, plan: &EspPlan, cb: &mut dyn FnMut(EspProgress)) -> Result<EspResult> {
    // Checksums first, before the board is touched.
    let mut blobs = Vec::new();
    for s in &plan.steps {
        let p = verify_file(pack_root, &s.file, &s.sha256)?;
        blobs.push(fs::read(&p)?);
    }
    cb(EspProgress { stage: "connecting".into(), step: 0, steps: plan.steps.len(), done: 0, total: 0 });
    let mut f = connect_or_ask(port, cb)?;
    let info = f.device_info().map_err(|e| anyhow!("{e}"))?;
    let have = info.chip.to_string();
    if !plan.chip.is_empty() && have != plan.chip {
        let _ = restart(f);
        bail!("This firmware is for an {} but the board on {port} is an {have}. Nothing was written.", plan.chip);
    }
    let flash_bytes = info.flash_size.size();
    if plan.needs_flash > flash_bytes {
        let _ = restart(f);
        bail!(
            "This firmware needs {} MB of flash but the board has {} MB, so it's probably for a different board. Nothing was written.",
            plan.needs_flash.div_ceil(1 << 20),
            flash_bytes >> 20
        );
    }
    if plan.erase {
        cb(EspProgress { stage: "erasing".into(), step: 0, steps: plan.steps.len(), done: 0, total: 0 });
        f.erase_flash().map_err(|e| anyhow!("Erase failed: {e}"))?;
    }
    // One call, so the parts are counted together.
    let segments: Vec<Segment> = plan.steps.iter().zip(&blobs).map(|(s, d)| Segment::new(s.addr, d)).collect();
    let steps = plan.steps.len();
    {
        let mut pr = Progress { step: 0, steps, total: 0, cb: &mut *cb };
        f.write_bins_to_flash(&segments, &mut pr)
            .map_err(|e| anyhow!("Writing the firmware failed: {e}. Try again; the board isn't harmed by a retry."))?;
    }
    cb(EspProgress { stage: "restarting".into(), step: steps, steps, done: 0, total: 0 });
    // Everything is written and checked, so a failed restart isn't a failed install.
    let _ = restart(f);
    Ok(EspResult { chip: have, flash_bytes, mac: info.mac_address.map(|m| m.to_string()), written: plan.steps.len() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn heltec() -> Value {
        json!({
            "board": "heltec-v3", "platform": "esp32s3",
            "partitions": [
                {"name": "app0", "subtype": "ota_0", "offset": "0x10000"}, {"name": "app1", "subtype": "ota_1", "offset": "0x340000"},
                {"name": "spiffs", "subtype": "spiffs", "offset": "0x670000"}
            ],
            "files": [
                {"file": "a.bin", "part": "app0", "size": 100, "sha256": "1"},
                {"file": "a.factory.bin", "part": "factory", "size": 200, "sha256": "2"},
                {"file": "lfs.bin", "part": "spiffs", "size": 0x180000, "sha256": "3"},
                {"file": "ota.bin", "part": "app1", "size": 50, "sha256": "4"}
            ]
        })
    }

    fn usb(vid: u16, pid: u16, serial: &str) -> serialport::UsbPortInfo {
        serialport::UsbPortInfo { vid, pid, serial_number: (!serial.is_empty()).then(|| serial.into()), manufacturer: None, product: None }
    }

    #[test]
    fn finds_the_same_board_again_in_update_mode() {
        // As a Heltec Wireless Tracker V2 shows up: running, then in its bootloader.
        let was = usb(0x303a, 0x0002, "A0B1C2D3E4F5");
        assert!(firmware_usb(&was));
        assert!(!firmware_usb(&usb(0x303a, 0x1001, "A0:B1:C2:D3:E4:F5")));
        assert!(!firmware_usb(&usb(0x10c4, 0xea60, "0001")));
        let other = ("other".to_string(), usb(0x303a, 0x1001, "A0:B1:C2:D3:E4:00"));
        let boot = ("boot".to_string(), usb(0x303a, 0x1001, "A0:B1:C2:D3:E4:F5"));
        assert_eq!(boot_port(&[("app".into(), was.clone()), other.clone()], &was), None);
        assert_eq!(boot_port(&[other.clone(), boot], &was).as_deref(), Some("boot"));
        // A board without a serial number never matches another.
        assert_eq!(boot_port(&[other], &usb(0x303a, 0x0002, "")), None);
    }

    #[test]
    fn update_writes_only_the_app_at_its_partition() {
        let p = plan("meshtastic", &heltec(), "esp32s3", Mode::Update).unwrap();
        assert!(!p.erase);
        assert_eq!(p.steps.iter().map(|s| (s.file.as_str(), s.addr)).collect::<Vec<_>>(), vec![("a.bin", 0x10000)]);
        assert_eq!(p.chip, "esp32s3");
    }

    #[test]
    fn full_install_erases_and_uses_the_boards_own_offsets() {
        let p = plan("meshtastic", &heltec(), "esp32s3", Mode::Full).unwrap();
        assert!(p.erase);
        let got: Vec<_> = p.steps.iter().map(|s| (s.file.as_str(), s.addr)).collect();
        assert_eq!(got, vec![("a.factory.bin", 0), ("ota.bin", 0x340000), ("lfs.bin", 0x670000)]);
        assert_eq!(p.needs_flash, 0x7F0000);
    }

    #[test]
    fn finds_partitions_by_type_whatever_the_board_calls_them() {
        // 4 MB boards (T-Beam and others) call them "app" and "flashApp".
        let t = json!({
            "board": "tbeam", "platform": "esp32",
            "partitions": [
                {"name": "app", "subtype": "ota_0", "offset": "0x010000"}, {"name": "flashApp", "subtype": "ota_1", "offset": "0x260000"},
                {"name": "spiffs", "subtype": "spiffs", "offset": "0x300000"}
            ],
            "files": [
                {"file": "a.bin", "part": "app0", "size": 1, "sha256": "1"},
                {"file": "f.bin", "part": "factory", "size": 1, "sha256": "2"},
                {"file": "o.bin", "part": "app1", "size": 1, "sha256": "3"},
                {"file": "l.bin", "part": "spiffs", "size": 1, "sha256": "4"}
            ]
        });
        assert_eq!(plan("meshtastic", &t, "esp32", Mode::Update).unwrap().steps[0].addr, 0x10000);
        let full: Vec<u32> = plan("meshtastic", &t, "esp32", Mode::Full).unwrap().steps.iter().map(|s| s.addr).collect();
        assert_eq!(full, vec![0, 0x260000, 0x300000]);
    }

    #[test]
    fn meshcore_uses_merged_for_full_and_app_for_update() {
        let t = json!({"board": "Heltec_v3", "files": [
            {"file": "m.bin", "part": "merged", "size": 10, "sha256": "1"},
            {"file": "a.bin", "part": "app", "size": 10, "sha256": "2"}]});
        assert_eq!(plan("meshcore", &t, "esp32s3", Mode::Full).unwrap().steps[0].addr, 0);
        assert_eq!(plan("meshcore", &t, "esp32s3", Mode::Update).unwrap().steps[0].addr, 0x10000);
        assert_eq!(plan("meshcore", &t, "", Mode::Full).unwrap().chip, "");
    }

    #[test]
    fn refuses_unsupported_boards_and_chips() {
        let mut t = heltec();
        t["board"] = json!("rak11200");
        assert!(plan("meshtastic", &t, "esp32", Mode::Update).is_err());
        assert!(plan("meshtastic", &heltec(), "nrf52840", Mode::Update).is_err());
    }
}
