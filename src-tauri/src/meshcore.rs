//! MeshCore radios over USB serial.
//!
//! Two kinds of firmware answer differently:
//!  * Companion firmware talks binary frames: Forge sends `<` + u16 length (LE)
//!    + payload, the radio answers `>` + u16 length + payload. Settings shared
//!    with the other firmware are read and written through its CLI frame
//!    (CMD_RUN_CLI_COMMAND, protocol v14+); channels, location and the
//!    Bluetooth PIN have their own frames.
//!  * Repeater, room-server and sensor firmware has a text command line:
//!    `get <key>` / `set <key> <value>` ending in `\r`, answered `  -> <reply>`.
//!
//! The same review-then-verify flow as Meshtastic: read everything, plan only
//! the differences, write, read back and compare.
//!
//! Over the mesh: a companion radio on the cable can log in to a repeater or
//! room server it knows (CMD_SEND_LOGIN with the admin password), then send it
//! the same `get`/`set` commands as encrypted command messages
//! (CMD_SEND_TXT_MSG, text type 1). Replies come back as queued messages,
//! announced by PUSH_CODE_MSG_WAITING and fetched with CMD_SYNC_NEXT_MESSAGE.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};

use crate::link::{open_wire, Target, Wire};

const CMD_APP_START: u8 = 1;
const CMD_SEND_TXT_MSG: u8 = 2;
const CMD_GET_CONTACTS: u8 = 4;
const CMD_SYNC_NEXT_MESSAGE: u8 = 10;
const CMD_SEND_LOGIN: u8 = 26;
const CMD_SET_ADVERT_LATLON: u8 = 14;
const CMD_REBOOT: u8 = 19;
pub(crate) const CMD_DEVICE_QUERY: u8 = 22;
const CMD_EXPORT_PRIVATE_KEY: u8 = 23;
const CMD_IMPORT_PRIVATE_KEY: u8 = 24;
const CMD_GET_CHANNEL: u8 = 31;
const CMD_SET_CHANNEL: u8 = 32;
const CMD_SET_DEVICE_PIN: u8 = 37;
const CMD_RUN_CLI_COMMAND: u8 = 66;

const RESP_OK: u8 = 0;
const RESP_ERR: u8 = 1;
const RESP_SELF_INFO: u8 = 5;
pub(crate) const RESP_DEVICE_INFO: u8 = 13;
const RESP_CHANNEL_INFO: u8 = 18;
const RESP_CLI_REPLY: u8 = 29;
const RESP_CONTACTS_START: u8 = 2;
const RESP_CONTACT: u8 = 3;
const RESP_END_OF_CONTACTS: u8 = 4;
const RESP_SENT: u8 = 6;
const RESP_CONTACT_MSG: u8 = 7;
const RESP_CHANNEL_MSG: u8 = 8;
const RESP_NO_MORE_MESSAGES: u8 = 10;
const RESP_PRIVATE_KEY: u8 = 14;
/// The firmware was built without that command.
const RESP_DISABLED: u8 = 15;
const RESP_CONTACT_MSG_V3: u8 = 16;
const RESP_CHANNEL_MSG_V3: u8 = 17;
const PUSH_MSG_WAITING: u8 = 0x83;
const PUSH_LOGIN_SUCCESS: u8 = 0x85;
const PUSH_LOGIN_FAIL: u8 = 0x86;
/// Message text type for command-line commands and their replies.
const TXT_TYPE_CLI_DATA: u8 = 1;
/// Contact types in the companion's contact list.
const ADV_TYPE_REPEATER: u8 = 2;
const ADV_TYPE_ROOM: u8 = 3;
/// How long one command may take to go out over the mesh and come back.
const MESH_WAIT: Duration = Duration::from_secs(20);
/// For a command the user typed: how long to wait for an answer to start, how
/// long a silence ends it, and the most it may take in all.
const COMMAND_WAIT: Duration = Duration::from_secs(5);
const COMMAND_QUIET: Duration = Duration::from_millis(500);
const COMMAND_MOST: Duration = Duration::from_secs(20);

/// The protocol version Forge speaks to companion firmware.
pub(crate) const APP_PROTOCOL: u8 = 3;
/// Companion firmware needs this protocol version for CLI frames.
const MIN_CLI_PROTOCOL: u8 = 14;

/// One setting Forge reads and writes with `get`/`set`.
#[derive(Debug, Clone, Copy)]
pub struct Key {
    pub key: &'static str,
    /// Read-only keys are shown but never written.
    pub read_only: bool,
    /// Secret keys never go into the log.
    pub secret: bool,
    pub companion: bool,
    pub cli: bool,
}

const fn k(key: &'static str, companion: bool, cli: bool) -> Key {
    Key { key, read_only: false, secret: false, companion, cli }
}

/// Every setting Forge handles, and which firmware has it.
pub const KEYS: &[Key] = &[
    k("name", true, true),
    k("radio", true, true),
    k("tx", true, true),
    k("af", true, true),
    k("rxdelay", true, true),
    k("txdelay", true, true),
    k("direct.txdelay", true, true),
    k("int.thresh", true, true),
    k("agc.reset.interval", true, true),
    k("multi.acks", true, true),
    k("path.hash.mode", true, true),
    k("dutycycle", true, true),
    k("fhss", true, true),
    k("tz.offset", true, false),
    k("lat", false, true),
    k("lon", false, true),
    k("repeat", false, true),
    k("advert.interval", false, true),
    k("flood.advert.interval", false, true),
    k("flood.max", false, true),
    k("owner.info", false, true),
    k("loop.detect", false, true),
    k("allow.read.only", false, true),
    Key { key: "guest.password", read_only: false, secret: true, companion: false, cli: true },
    Key { key: "role", read_only: true, secret: false, companion: false, cli: true },
    Key { key: "public.key", read_only: true, secret: false, companion: false, cli: true },
];

pub fn key(name: &str) -> Option<&'static Key> {
    KEYS.iter().find(|k| k.key == name)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct McChannel {
    pub index: u8,
    pub name: String,
    /// 128-bit channel key, base64.
    pub secret: String,
}

/// A repeater or room server the companion radio has heard, which Forge can
/// log in to over the mesh.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McContact {
    pub public_key: String,
    pub name: String,
    /// "repeater" or "room_server".
    pub kind: String,
    /// Hops on the known route, or None when the radio would flood to find it.
    pub hops: Option<u8>,
    /// When it last advertised (seconds since 1970, by its own clock).
    pub last_advert: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McState {
    /// "companion", or the role a command-line radio reports ("repeater", "room_server", "sensor").
    pub kind: String,
    pub target: Option<Target>,
    /// Set when this radio was read over the mesh: the node id of the companion that reached it.
    #[serde(default)]
    pub via: Option<String>,
    pub read_at: String,
    /// First 8 hex digits of the public key, like the MeshCore apps show.
    pub node_id: String,
    pub public_key: String,
    pub firmware: String,
    pub build_date: String,
    pub board: String,
    pub protocol: u8,
    pub settings: BTreeMap<String, String>,
    pub channels: Vec<McChannel>,
    pub max_channels: u8,
    /// Companion only: advert location (degrees) and Bluetooth PIN (0 = random each pairing).
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub ble_pin: Option<u32>,
    pub max_tx: Option<i8>,
    /// NOTORYX FHSS 3.3 and newer: "off", or the check code of the hopping key
    /// in use. The radio never gives the key itself back, so this isn't a
    /// setting: backups, kits and plans can't carry it.
    #[serde(default)]
    pub hop_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct McPlan {
    #[serde(default)]
    pub settings: BTreeMap<String, String>,
    #[serde(default)]
    pub channels: Vec<McChannel>,
    #[serde(default)]
    pub lat: Option<f64>,
    #[serde(default)]
    pub lon: Option<f64>,
    #[serde(default)]
    pub ble_pin: Option<u32>,
    /// Command-line radios only: the admin password. Write-only; it can't be read back.
    #[serde(default)]
    pub admin_password: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct McChange {
    pub path: String,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct McWriteResult {
    pub written: usize,
    pub verified: bool,
    pub mismatches: Vec<McChange>,
    pub after: Option<McState>,
    /// Radio settings only take effect after a restart.
    pub restarted: bool,
    /// Settings the radio is using but said it couldn't save, so a restart undoes them.
    pub unsaved: Vec<String>,
}

/// What came back from a command the user typed.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct McReply {
    /// "reply"; "silent" (nothing came back, which some commands do); "refused"
    /// (a companion's firmware said no); or "disconnected" (as after a restart).
    pub status: &'static str,
    pub text: String,
}

/// The longest command every link carries: the firmware's own line buffer is
/// 160 bytes, and a companion frame has room for 159 after the mesh header.
pub const MAX_COMMAND: usize = 159;

/// A command shortened to what may be shown in the log or an error: the word
/// it starts with, and for `get`/`set` the setting's name. Never a value, which
/// could be a password or a key.
fn shown(cmd: &str) -> String {
    let mut w = cmd.split_whitespace();
    let first = w.next().unwrap_or_default();
    let name = if matches!(first.to_ascii_lowercase().as_str(), "get" | "set") { w.next() } else { None };
    let more = if w.next().is_some() { " …" } else { "" };
    name.map_or_else(|| format!("{first}{more}"), |n| format!("{first} {n}{more}"))
}

/// Radio output made safe to show: no colour codes or control characters, and
/// no blank lines at either end.
fn clean_output(lines: &[String]) -> String {
    let clean: Vec<String> = lines
        .iter()
        .map(|l| {
            let l = crate::link::strip_ansi(l.strip_prefix("  -> ").unwrap_or(l));
            l.chars().filter(|c| *c == '\t' || !c.is_control()).collect::<String>().trim_end().to_string()
        })
        .collect();
    let from = clean.iter().position(|l| !l.is_empty()).unwrap_or(clean.len());
    let to = clean.iter().rposition(|l| !l.is_empty()).map_or(from, |i| i + 1);
    clean[from..to].join("\n")
}

type Log<'a> = &'a (dyn Fn(&str, &str) + Sync);

pub struct McSession {
    pub target: Target,
    wire: Option<Box<dyn Wire>>,
    buf: Vec<u8>,
    text: Vec<u8>,
    frames: std::collections::VecDeque<Vec<u8>>,
    lines: std::collections::VecDeque<String>,
    companion: Option<bool>,
    pub state: Option<McState>,
    /// While set, command-line commands go over the mesh to this radio (first 6 bytes of its key).
    mesh_to: Option<[u8; 6]>,
    /// Radios read over the mesh, by public key (hex).
    remotes: BTreeMap<String, McState>,
    /// Other messages that arrived while waiting for a reply over the mesh.
    /// Fetching them takes them off the radio, so they go to the activity log.
    other_messages: Vec<String>,
}

fn b64(b: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(b)
}

fn unb64(s: &str) -> Result<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|_| anyhow!("That channel key isn't valid base64"))
}

fn cstr(b: &[u8]) -> String {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).trim().to_string()
}

/// A typed command as it will be sent, or why it can't be.
fn check_command(cmd: &str) -> Result<&str> {
    let cmd = cmd.trim();
    if cmd.is_empty() {
        bail!("Type a command first");
    }
    if cmd.chars().any(char::is_control) {
        bail!("Send one command at a time, with no line breaks");
    }
    if cmd.len() > MAX_COMMAND {
        bail!("That command is {} bytes long. The radio takes up to {MAX_COMMAND}", cmd.len());
    }
    Ok(cmd)
}

fn mentions_private_key(cmd: &str) -> bool {
    cmd.to_ascii_lowercase().contains("prv.key")
}

fn reply_of(text: &str) -> McReply {
    let lines: Vec<String> = text.lines().map(str::to_string).collect();
    let text = clean_output(&lines);
    McReply { status: if text.is_empty() { "silent" } else { "reply" }, text }
}

/// The value part of a CLI reply ("> 915.0" -> "915.0"), or None for errors.
pub fn reply_value(reply: &str) -> Option<String> {
    let r = reply.trim();
    // Companion replies may echo a "xx|" prefix; Forge never sends one.
    let r = r.strip_prefix('>').map(str::trim)?;
    Some(r.to_string())
}

/// Whether a `set` reply means the radio accepted it.
pub fn reply_ok(reply: &str) -> bool {
    let r = reply.trim().to_ascii_lowercase();
    !(r.is_empty() || r.contains("error") || r.starts_with("err ") || r.contains("unknown") || r.contains("invalid") || r.contains("must be") || r.starts_with("??"))
}

/// Whether the radio took a setting but couldn't save it, as in
/// "OK - FHSS auto, but not saved". Reading it back can't show this.
fn reply_unsaved(reply: &str) -> bool {
    reply.to_ascii_lowercase().contains("not saved")
}

/// A write that stopped early, naming what the radio had already taken but
/// couldn't save. The app reads the names in the brackets when it restores a backup.
fn with_unsaved(e: anyhow::Error, unsaved: &[String]) -> anyhow::Error {
    if unsaved.is_empty() {
        return e;
    }
    anyhow!("{e}. The radio also couldn't save an earlier change, so a restart will undo it (not saved: {})", unsaved.join(", "))
}

/// The activity log's line about reading a write back.
fn verify_line(changes: usize, mismatches: usize, unsaved: usize, mesh: &str) -> String {
    if mismatches > 0 {
        format!("{mismatches} change(s) didn't stick")
    } else if unsaved > 0 {
        format!("The radio is using all {changes} changes but couldn't save {unsaved} of them, so a restart will undo that")
    } else {
        format!("Read back {changes} of {changes} changes{mesh} — matches")
    }
}

/// Whether `p` is a frequency hopping plan: `count,low,high,bw,sf,cr` with
/// one or two seeds after the count, as in "50,1,902.000,928.000,125.000,7,5".
fn fhss_plan_ok(p: &str) -> bool {
    let f: Vec<&str> = p.split(',').collect();
    (6..=8).contains(&f.len()) && f.iter().all(|x| !x.is_empty() && x.parse::<f64>().is_ok_and(|n| n >= 0.0))
}

/// What `get fhss` reports, reduced to the value Forge writes back: "off",
/// the plan while hopping in automatic mode, or the plan and "follow" or
/// "leader". The reply also carries the lock state, slot and frequency
/// ("50,1,902.000,928.000,125.000,7,5 auto locked slot=3 hz=912140000 radio2=off"),
/// which change by the second and aren't settings. None when the reply isn't
/// a hopping status: firmware built without frequency hopping.
pub fn fhss_value(v: &str) -> Option<String> {
    let mut w = v.split_whitespace();
    let (plan, mode) = (w.next()?, w.next()?);
    if !fhss_plan_ok(plan) {
        return None;
    }
    match mode {
        "off" => Some("off".into()),
        "auto" => Some(plan.into()),
        "follow" | "leader" => Some(format!("{plan} {mode}")),
        _ => None,
    }
}

/// `get fhss.key` answers "off" or "on check=1a2b".
fn hop_key_state(v: &str) -> Option<String> {
    let mut w = v.split_whitespace();
    match (w.next()?, w.next()) {
        ("off", None) => Some("off".into()),
        ("on", Some(c)) => c.strip_prefix("check=").map(str::to_string),
        _ => None,
    }
}

/// A hopping value Forge may write: "off", or a plan with an optional mode.
fn fhss_parts(v: &str) -> Option<(&str, Option<&str>)> {
    let v = v.trim();
    if v.eq_ignore_ascii_case("off") {
        return Some(("off", None));
    }
    let mut w = v.split_whitespace();
    let (plan, mode) = (w.next()?, w.next());
    (fhss_plan_ok(plan) && matches!(mode, None | Some("follow") | Some("leader")) && w.next().is_none()).then_some((plan, mode))
}

/// Compare a planned value with what the radio reports. Numbers (and lists of
/// numbers like "915.000,250.000,10,5") compare by value, on/off ignores case.
pub fn same_value(a: &str, b: &str) -> bool {
    let (a, b) = (a.trim(), b.trim());
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    let nums = |s: &str| s.split(',').map(|p| p.trim().parse::<f64>()).collect::<Result<Vec<_>, _>>();
    match (nums(a), nums(b)) {
        (Ok(x), Ok(y)) if x.len() == y.len() => x.iter().zip(&y).all(|(p, q)| (p - q).abs() < 0.0015),
        _ => false,
    }
}

impl McSession {
    pub fn new(target: Target) -> Self {
        McSession {
            target,
            wire: None,
            buf: Vec::new(),
            text: Vec::new(),
            frames: Default::default(),
            lines: Default::default(),
            companion: None,
            state: None,
            mesh_to: None,
            remotes: BTreeMap::new(),
            other_messages: Vec::new(),
        }
    }

    pub fn close(&mut self) {
        self.wire = None;
    }

    fn wire(&mut self) -> Result<&mut Box<dyn Wire>> {
        if self.wire.is_none() {
            self.wire = Some(open_wire(&self.target)?);
        }
        Ok(self.wire.as_mut().unwrap())
    }

    fn send_frame(&mut self, payload: &[u8]) -> Result<()> {
        let mut out = vec![b'<', (payload.len() & 0xff) as u8, (payload.len() >> 8) as u8];
        out.extend_from_slice(payload);
        let w = self.wire()?;
        w.write_all(&out)?;
        w.flush()?;
        Ok(())
    }

    fn send_line(&mut self, line: &str) -> Result<()> {
        let w = self.wire()?;
        w.write_all(line.as_bytes())?;
        w.write_all(b"\r")?;
        w.flush()?;
        Ok(())
    }

    /// Read whatever has arrived, splitting `>` frames from text lines.
    fn pump(&mut self, wait: Duration) -> Result<()> {
        let w = self.wire()?;
        w.set_wait(wait.max(Duration::from_millis(10)))?;
        let mut b = [0u8; 1024];
        match w.read(&mut b) {
            Ok(0) => bail!("The radio closed the connection"),
            Ok(n) => self.buf.extend_from_slice(&b[..n]),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) => {}
            Err(e) => return Err(anyhow!(e).context("Lost the connection to the radio")),
        }
        loop {
            // A `>` frame, but only from companion firmware (or while still finding out).
            if self.companion != Some(false) && self.buf.first() == Some(&b'>') {
                if self.buf.len() < 3 {
                    break;
                }
                let len = self.buf[1] as usize | (self.buf[2] as usize) << 8;
                if (1..=300).contains(&len) {
                    if self.buf.len() < 3 + len {
                        break; // wait for the rest
                    }
                    let f = self.buf[3..3 + len].to_vec();
                    self.buf.drain(..3 + len);
                    self.frames.push_back(f);
                    continue;
                }
            }
            let Some(&c) = self.buf.first() else { break };
            self.buf.remove(0);
            if c == b'\n' {
                let line = String::from_utf8_lossy(&self.text).trim_end_matches('\r').to_string();
                self.text.clear();
                self.lines.push_back(line);
            } else {
                self.text.push(c);
                if self.text.len() > 600 {
                    self.text.clear();
                }
            }
        }
        Ok(())
    }

    fn next_frame(&mut self, wait: Duration) -> Result<Option<Vec<u8>>> {
        let until = Instant::now() + wait;
        loop {
            if let Some(f) = self.frames.pop_front() {
                return Ok(Some(f));
            }
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            self.pump(left.min(Duration::from_millis(200)))?;
        }
    }

    /// Send a frame and wait for the reply with one of the given codes,
    /// skipping pushes (codes 0x80+) and anything else unexpected.
    fn request(&mut self, payload: &[u8], want: &[u8], wait: Duration) -> Result<Vec<u8>> {
        self.send_frame(payload)?;
        let until = Instant::now() + wait;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let Some(f) = self.next_frame(left)? else {
                bail!("The radio didn't answer");
            };
            if want.contains(&f[0]) {
                return Ok(f);
            }
        }
    }

    /// Run one command-line command and return its reply text.
    fn cli(&mut self, cmd: &str) -> Result<String> {
        if let Some(to) = self.mesh_to {
            return self.mesh_cli(to, cmd);
        }
        if self.companion == Some(true) {
            // A reply that came too late for an earlier command isn't this one's.
            self.frames.retain(|f| f[0] != RESP_CLI_REPLY);
            let mut p = vec![CMD_RUN_CLI_COMMAND];
            p.extend_from_slice(cmd.as_bytes());
            let f = self.request(&p, &[RESP_CLI_REPLY, RESP_ERR], Duration::from_secs(4))?;
            if f[0] == RESP_ERR {
                bail!("The radio refused \"{}\"", shown(cmd));
            }
            return Ok(String::from_utf8_lossy(&f[1..]).to_string());
        }
        self.lines.clear();
        self.send_line(cmd)?;
        let until = Instant::now() + Duration::from_secs(4);
        loop {
            while let Some(l) = self.lines.pop_front() {
                if let Some(r) = l.strip_prefix("  -> ") {
                    return Ok(r.to_string());
                }
            }
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                bail!("The radio didn't answer \"{}\"", shown(cmd));
            }
            self.pump(left.min(Duration::from_millis(200)))?;
        }
    }

    /// Run a command the user typed, whatever it is, on the radio on the cable.
    /// Custom firmware may answer in several lines or not at all, so everything
    /// it prints comes back. Neither the command's values nor the reply are logged.
    pub fn run_command(&mut self, cmd: &str, network_ok: bool, log: Log) -> Result<McReply> {
        let cmd = check_command(cmd)?;
        if mentions_private_key(cmd) {
            self.key_may_cross(network_ok)?;
        }
        self.detect(log)?;
        log("command", &format!("Sent \"{}\"", shown(cmd)));
        let r = if self.companion == Some(true) { self.companion_command(cmd) } else { self.line_command(cmd) };
        match r {
            Ok(r) => Ok(r),
            Err(e) => {
                // Let go of the port, so the next read finds the radio again.
                self.close();
                self.companion = None;
                log("link", &format!("{e:#}"));
                Ok(McReply { status: "disconnected", text: String::new() })
            }
        }
    }

    fn companion_command(&mut self, cmd: &str) -> Result<McReply> {
        // Take in anything already on its way, then drop replies that came too late.
        self.pump(Duration::from_millis(20))?;
        self.frames.retain(|f| f[0] != RESP_CLI_REPLY && f[0] != RESP_ERR);
        let mut p = vec![CMD_RUN_CLI_COMMAND];
        p.extend_from_slice(cmd.as_bytes());
        self.send_frame(&p)?;
        let until = Instant::now() + COMMAND_WAIT;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let Some(f) = self.next_frame(left)? else { return Ok(McReply { status: "silent", text: String::new() }) };
            match f[0] {
                RESP_CLI_REPLY => {
                    let text = String::from_utf8_lossy(&f[1..]).trim_end_matches('\0').to_string();
                    return Ok(reply_of(&text));
                }
                RESP_ERR => return Ok(McReply { status: "refused", text: String::new() }),
                _ => {}
            }
        }
    }

    /// Send a line and collect what the radio prints until it goes quiet.
    fn line_command(&mut self, cmd: &str) -> Result<McReply> {
        self.pump(Duration::from_millis(20))?;
        self.lines.clear();
        self.text.clear();
        self.send_line(cmd)?;
        let started = Instant::now();
        let (mut out, mut size) = (Vec::<String>::new(), 0);
        let (mut echoed, mut last, mut partial) = (false, Instant::now(), 0);
        loop {
            self.pump(Duration::from_millis(50))?;
            while let Some(l) = self.lines.pop_front() {
                last = Instant::now();
                // The radio echoes what it's sent; that isn't part of its answer.
                if !echoed && l.trim() == cmd {
                    echoed = true;
                    continue;
                }
                size += l.len();
                out.push(l);
            }
            if self.text.len() != partial {
                partial = self.text.len();
                last = Instant::now();
            }
            let tail = String::from_utf8_lossy(&self.text).to_string();
            let echoing = !echoed && cmd.starts_with(tail.trim_end_matches('\r'));
            let answered = out.iter().any(|l| !l.trim().is_empty()) || !(tail.trim().is_empty() || echoing);
            let quiet = last.elapsed() >= COMMAND_QUIET;
            let waited = started.elapsed();
            if (answered && quiet) || (!answered && waited >= COMMAND_WAIT) || waited >= COMMAND_MOST || size > 32_000 {
                if !echoing {
                    out.push(tail);
                }
                self.text.clear();
                return Ok(reply_of(&clean_output(&out)));
            }
        }
    }

    /// Run a command the user typed on a radio reached over the mesh. It goes
    /// out once: sending it again could run it twice.
    pub fn remote_command(&mut self, public_key: &str, cmd: &str, log: Log) -> Result<McReply> {
        let cmd = check_command(cmd)?;
        if !self.remotes.contains_key(&public_key.to_ascii_lowercase()) {
            bail!("Read that radio over the mesh first");
        }
        log("command", &format!("Sent \"{}\" over the mesh", shown(cmd)));
        let r = self.over_mesh(public_key, |s| {
            s.take_waiting_messages()?;
            s.mesh_ask(s.mesh_to.unwrap_or_default(), cmd, 0)
        });
        self.log_other_messages(log);
        Ok(r?.map_or(McReply { status: "silent", text: String::new() }, |t| reply_of(&t)))
    }

    /// Empty the companion's message queue, so a late reply to an earlier
    /// command isn't taken for the next one's.
    fn take_waiting_messages(&mut self) -> Result<()> {
        for _ in 0..64 {
            self.send_frame(&[CMD_SYNC_NEXT_MESSAGE])?;
            let f = loop {
                match self.next_frame(Duration::from_secs(3))? {
                    Some(f) if f[0] >= 0x80 => continue, // a push, not the answer
                    f => break f,
                }
            };
            let Some(f) = f.filter(|f| f[0] != RESP_NO_MORE_MESSAGES) else { break };
            if parse_message(&f).is_none_or(|(_, kind, _)| kind != TXT_TYPE_CLI_DATA) {
                self.keep_message(&f);
            }
        }
        Ok(())
    }

    /// Find out which firmware is on the port. Companion first (it ignores
    /// text), then the command line (it ignores a lone frame with no `\r`).
    fn detect(&mut self, log: Log) -> Result<()> {
        if self.companion.is_some() {
            return Ok(());
        }
        // Listen first, sending nothing. Opening the port restarts many ESP32
        // boards; if the chip's boot text shows up, wait until it goes quiet.
        let start = Instant::now();
        let mut heard: Vec<String> = Vec::new();
        let mut last_text = start;
        let mut booting = false;
        loop {
            let before = self.lines.len() + self.text.len();
            self.pump(Duration::from_millis(200))?;
            if self.lines.len() + self.text.len() != before {
                last_text = Instant::now();
            }
            heard.extend(self.lines.drain(..));
            booting = booting || heard.iter().any(|l| l.starts_with("ESP-ROM") || l.starts_with("rst:"));
            let quiet = last_text.elapsed() > Duration::from_millis(if booting { 2500 } else { 1200 });
            if (quiet && start.elapsed() > Duration::from_millis(1200)) || start.elapsed() > Duration::from_secs(10) {
                break;
            }
        }
        self.text.clear();
        if heard.iter().any(|l| l.to_ascii_lowercase().contains("waiting for download")) {
            bail!(crate::meshtastic::update_mode_msg(&self.target.label()));
        }
        self.companion = None;
        for _ in 0..3 {
            if self.request(&[CMD_DEVICE_QUERY, APP_PROTOCOL], &[RESP_DEVICE_INFO], Duration::from_millis(2000)).is_ok() {
                self.companion = Some(true);
                log("read", "MeshCore companion firmware");
                return Ok(());
            }
            // Command-line firmware echoes every byte it gets; companion firmware never does.
            if !self.text.is_empty() || !self.lines.is_empty() {
                break;
            }
        }
        self.companion = Some(false);
        self.buf.clear();
        self.text.clear();
        // Clear any half-typed line, then ask for the version.
        self.send_line("")?;
        std::thread::sleep(Duration::from_millis(300));
        self.pump(Duration::from_millis(100))?;
        match self.cli("ver") {
            Ok(v) if !v.trim().is_empty() => {
                log("read", &format!("MeshCore command line: {v}"));
                Ok(())
            }
            _ => {
                self.companion = None;
                bail!(
                    "{} doesn't look like a MeshCore radio: it didn't answer as companion or command-line firmware. \
                     If it runs Meshtastic, switch to Meshtastic at the top.",
                    self.target.label()
                )
            }
        }
    }

    pub fn read(&mut self, log: Log) -> Result<McState> {
        let started = Instant::now();
        self.detect(log)?;
        let mut st = McState { target: Some(self.target.clone()), ..Default::default() };
        if self.companion == Some(true) {
            let di = self.request(&[CMD_DEVICE_QUERY, APP_PROTOCOL], &[RESP_DEVICE_INFO], Duration::from_secs(3))?;
            st.kind = "companion".into();
            st.protocol = di[1];
            if di.len() >= 80 {
                st.max_channels = di[3];
                st.ble_pin = Some(u32::from_le_bytes(di[4..8].try_into()?));
                st.build_date = cstr(&di[8..20]);
                st.board = cstr(&di[20..60]);
                st.firmware = cstr(&di[60..80]);
            }
            let mut start = vec![CMD_APP_START, 0, 0, 0, 0, 0, 0, 0];
            start.extend_from_slice(b"NOTORYX Forge");
            let si = self.request(&start, &[RESP_SELF_INFO], Duration::from_secs(3))?;
            if si.len() < 58 {
                bail!("The radio's self-description was too short");
            }
            st.max_tx = Some(si[3] as i8);
            st.public_key = hex::encode(&si[4..36]);
            st.lat = Some(i32::from_le_bytes(si[36..40].try_into()?) as f64 / 1e6);
            st.lon = Some(i32::from_le_bytes(si[40..44].try_into()?) as f64 / 1e6);
            if st.protocol < MIN_CLI_PROTOCOL {
                bail!("This MeshCore firmware is too old for Forge (protocol {}). Update it from the Firmware tab first.", st.protocol);
            }
            for i in 0..st.max_channels {
                let f = self.request(&[CMD_GET_CHANNEL, i], &[RESP_CHANNEL_INFO, RESP_ERR], Duration::from_secs(3))?;
                if f[0] != RESP_CHANNEL_INFO || f.len() < 50 {
                    break;
                }
                st.channels.push(McChannel { index: f[1], name: cstr(&f[2..34]), secret: b64(&f[34..50]) });
            }
        } else {
            self.read_cli_into(&mut st, log)?;
        }
        if self.companion == Some(true) {
            self.read_settings(&mut st, true, log)?;
        }
        if st.settings.contains_key("fhss") {
            st.hop_key = self.read_hop_key();
        }
        st.node_id = st.public_key.chars().take(8).collect();
        st.read_at = chrono::Local::now().to_rfc3339();
        log(
            "read",
            &format!(
                "MeshCore {}: {} settings, {} channels — {:.1} s",
                st.kind,
                st.settings.len(),
                st.channels.len(),
                started.elapsed().as_secs_f32()
            ),
        );
        self.state = Some(st.clone());
        Ok(st)
    }

    /// Version, board and every setting of a command-line radio (on the cable, or over the mesh).
    fn read_cli_into(&mut self, st: &mut McState, log: Log) -> Result<()> {
        st.kind = "cli".into();
        let v = self.cli("ver")?;
        let (fw, date) = v.split_once(" (Build: ").unwrap_or((v.as_str(), ""));
        st.firmware = fw.trim().into();
        st.build_date = date.trim_end_matches(')').into();
        st.board = self.cli("board").unwrap_or_default().trim().into();
        self.read_settings(st, false, log)?;
        if let Some(role) = st.settings.get("role") {
            st.kind = role.to_ascii_lowercase().replace(' ', "_");
        }
        st.public_key = st.settings.get("public.key").cloned().unwrap_or_default().to_ascii_lowercase();
        Ok(())
    }

    fn read_settings(&mut self, st: &mut McState, companion: bool, log: Log) -> Result<()> {
        let mut misses = 0;
        for k in KEYS.iter().filter(|k| if companion { k.companion } else { k.cli }) {
            match self.cli(&format!("get {}", k.key)) {
                Ok(r) => {
                    misses = 0;
                    // A hopping status is reduced to its setting; other firmware has no such key.
                    let v = reply_value(&r).and_then(|v| if k.key == "fhss" { fhss_value(&v) } else { Some(v) });
                    if let Some(v) = v {
                        st.settings.insert(k.key.into(), v);
                    }
                }
                Err(e) => {
                    log("info", &format!("{} not read: {e}", k.key));
                    misses += 1;
                    // Over the mesh, three silences in a row means the radio is out of reach.
                    if self.mesh_to.is_some() && misses >= 3 {
                        bail!("The radio stopped answering over the mesh. Try again, or move closer.");
                    }
                }
            }
        }
        Ok(())
    }

    /// Write settings and the admin password with `set` commands. Returns how many
    /// were written, and adds the ones the radio couldn't save to `unsaved`.
    fn write_cli_settings(&mut self, before: &McState, plan: &McPlan, unsaved: &mut Vec<String>, log: Log) -> Result<usize> {
        let mut written = 0;
        // The radio refuses new radio settings while it is hopping, so hopping
        // is turned off before the other settings and turned on after them.
        let fhss = plan.settings.get("fhss").filter(|v| !before.settings.get("fhss").is_some_and(|b| same_value(b, v)));
        let fhss_off = fhss.is_some_and(|v| v.trim().eq_ignore_ascii_case("off"));
        if fhss_off {
            if !self.set_fhss("off", log)? {
                unsaved.push("fhss".to_string());
            }
            written += 1;
        }
        for (k, v) in &plan.settings {
            if k == "fhss" || before.settings.get(k).is_some_and(|b| same_value(b, v)) {
                continue;
            }
            let r = self.cli(&format!("set {k} {v}"))?;
            if !reply_ok(&r) {
                bail!("The radio refused {k}: {}", r.trim());
            }
            if reply_unsaved(&r) {
                unsaved.push(k.clone());
            }
            log("write", &format!("Set {k}"));
            written += 1;
        }
        if let Some(v) = fhss.filter(|_| !fhss_off) {
            if !self.set_fhss(v, log)? {
                unsaved.push("fhss".to_string());
            }
            written += 1;
        }
        if let Some(pw) = &plan.admin_password {
            let r = self.cli(&format!("password {pw}"))?;
            if !reply_ok(&r) {
                bail!("The radio refused the new admin password: {}", r.trim());
            }
            log("write", "Set the admin password");
            written += 1;
        }
        Ok(written)
    }

    /// Turn frequency hopping off, or save a plan and start hopping. A new
    /// plan always starts in automatic mode; "follow" and "leader" are a
    /// second command that keeps the plan just saved. Returns whether the
    /// radio saved it: each command saves everything, so the last one counts.
    fn set_fhss(&mut self, value: &str, log: Log) -> Result<bool> {
        let (plan, mode) = fhss_parts(value).ok_or_else(|| anyhow!("That isn't a frequency hopping plan"))?;
        let mut saved = true;
        for arg in [Some(plan), mode].into_iter().flatten() {
            let r = self.cli(&format!("set fhss {arg}"))?;
            if !r.trim().starts_with("OK") {
                bail!("The radio refused frequency hopping: {}", r.trim());
            }
            saved = !reply_unsaved(&r);
        }
        log("write", if plan == "off" { "Turned frequency hopping off" } else { "Set the frequency hopping plan" });
        Ok(saved)
    }

    /// The hopping key's state: "off", its check code, or None on firmware without one.
    fn read_hop_key(&mut self) -> Option<String> {
        hop_key_state(&reply_value(&self.cli("get fhss.key").ok()?)?)
    }

    /// Set the key that signs hopping beacons ("off", or 32 hex digits), then
    /// read the radio again. The key never goes into the log or an error.
    pub fn set_hop_key(&mut self, key: &str, log: Log) -> Result<McState> {
        let key = key.trim().to_ascii_lowercase();
        if key != "off" && !(key.len() == 32 && key.chars().all(|c| c.is_ascii_hexdigit())) {
            bail!("A hopping key is 32 characters, using only 0-9 and a-f");
        }
        if self.read_hop_key().is_none() {
            bail!("This radio's firmware has no hopping key. It needs NOTORYX FHSS 3.3 or newer.");
        }
        let r = self.cli(&format!("set fhss.key {key}"))?;
        let r = r.trim();
        if !r.starts_with("OK") {
            bail!("The radio refused the hopping key");
        }
        if reply_unsaved(r) {
            bail!("The radio is using the hopping key but couldn't save it, so it will be gone after a restart");
        }
        let want = if key == "off" { Some("off".to_string()) } else { r.split("check=").nth(1).and_then(|c| c.split_whitespace().next()).map(str::to_string) };
        let st = self.read(log)?;
        if want.is_none() || st.hop_key != want {
            bail!("The radio didn't keep the hopping key. Try again.");
        }
        log("write", if key == "off" { "Turned the hopping key off" } else { "Set the hopping key" });
        Ok(st)
    }

    fn need_companion(&self) -> Result<()> {
        if self.state.as_ref().map(|s| s.kind.as_str()) != Some("companion") {
            bail!("Programming over the mesh needs a MeshCore companion radio on the cable");
        }
        Ok(())
    }

    /// The repeaters and room servers the companion radio knows.
    pub fn contacts(&mut self) -> Result<Vec<McContact>> {
        self.need_companion()?;
        self.request(&[CMD_GET_CONTACTS], &[RESP_CONTACTS_START], Duration::from_secs(4))?;
        let mut out = Vec::new();
        let until = Instant::now() + Duration::from_secs(15);
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let Some(f) = self.next_frame(left)? else { bail!("The radio stopped sending its contact list") };
            match f[0] {
                RESP_END_OF_CONTACTS => break,
                RESP_CONTACT => {
                    if let Some(c) = parse_contact(&f) {
                        out.push(c);
                    }
                }
                _ => {}
            }
        }
        out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok(out)
    }

    fn mesh_key(&self, public_key: &str) -> Result<Vec<u8>> {
        let k = hex::decode(public_key.trim()).map_err(|_| anyhow!("That isn't a MeshCore public key"))?;
        if k.len() != 32 {
            bail!("That isn't a MeshCore public key");
        }
        Ok(k)
    }

    /// Log in to a repeater or room server as its admin.
    pub fn login(&mut self, public_key: &str, password: &str, log: Log) -> Result<()> {
        self.need_companion()?;
        let key = self.mesh_key(public_key)?;
        if password.is_empty() || password.len() > 15 {
            bail!("Type the radio's admin password (up to 15 characters)");
        }
        let mut p = vec![CMD_SEND_LOGIN];
        p.extend_from_slice(&key);
        p.extend_from_slice(password.as_bytes());
        let f = self.request(&p, &[RESP_SENT, RESP_ERR], Duration::from_secs(4))?;
        if f[0] == RESP_ERR {
            bail!("Your radio doesn't have that repeater in its contacts any more");
        }
        let est = if f.len() >= 10 { u32::from_le_bytes(f[6..10].try_into()?) } else { 0 };
        let wait = Duration::from_millis((est as u64 * 2).clamp(10_000, 45_000));
        log("link", &format!("Logging in to {} over the mesh", &public_key[..8]));
        let until = Instant::now() + wait;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let Some(f) = self.next_frame(left)? else {
                bail!("The radio didn't answer the login. It may be out of range: try again, or from closer.");
            };
            if (f[0] == PUSH_LOGIN_SUCCESS || f[0] == PUSH_LOGIN_FAIL) && f.len() >= 8 && f[2..8] == key[..6] {
                if f[0] == PUSH_LOGIN_FAIL {
                    bail!("Wrong password: the radio refused the login");
                }
                if f[1] != 1 {
                    bail!("That password logs in as a guest. Use the admin password to change settings.");
                }
                log("link", "Logged in as admin");
                return Ok(());
            }
        }
    }

    /// Send one of Forge's own commands over the mesh and wait for its reply, trying twice.
    fn mesh_cli(&mut self, to: [u8; 6], cmd: &str) -> Result<String> {
        for attempt in 0..2u8 {
            if let Some(r) = self.mesh_ask(to, cmd, attempt)? {
                return Ok(r);
            }
        }
        bail!("No answer over the mesh to \"{}\"", shown(cmd))
    }

    /// Send a command over the mesh once. None when no answer came in time.
    fn mesh_ask(&mut self, to: [u8; 6], cmd: &str, attempt: u8) -> Result<Option<String>> {
        let mut p = vec![CMD_SEND_TXT_MSG, TXT_TYPE_CLI_DATA, attempt, 0, 0, 0, 0];
        p.extend_from_slice(&to);
        p.extend_from_slice(cmd.as_bytes());
        // `request` skips pushes, so the reply is also fetched by asking every few seconds.
        let f = self.request(&p, &[RESP_SENT, RESP_ERR], Duration::from_secs(4))?;
        if f[0] == RESP_ERR {
            bail!("Your radio couldn't send to that repeater");
        }
        let until = Instant::now() + MESH_WAIT;
        let mut next_sync = Instant::now() + Duration::from_millis(800);
        while Instant::now() < until {
            if Instant::now() >= next_sync {
                self.send_frame(&[CMD_SYNC_NEXT_MESSAGE])?;
                next_sync = Instant::now() + Duration::from_secs(2);
            }
            let Some(f) = self.next_frame(Duration::from_millis(300))? else { continue };
            match f[0] {
                PUSH_MSG_WAITING => next_sync = Instant::now(),
                RESP_CONTACT_MSG | RESP_CONTACT_MSG_V3 => {
                    next_sync = Instant::now(); // there may be more
                    if let Some((from, kind, text)) = parse_message(&f) {
                        if from == to && kind == TXT_TYPE_CLI_DATA {
                            return Ok(Some(text));
                        }
                    }
                    self.keep_message(&f);
                }
                RESP_CHANNEL_MSG | RESP_CHANNEL_MSG_V3 => {
                    next_sync = Instant::now();
                    self.keep_message(&f);
                }
                _ => {}
            }
        }
        Ok(None)
    }

    /// Run `f` with command-line commands going over the mesh to `public_key`.
    fn over_mesh<T>(&mut self, public_key: &str, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.need_companion()?;
        let key = self.mesh_key(public_key)?;
        self.mesh_to = Some(key[..6].try_into()?);
        let r = f(self);
        self.mesh_to = None;
        r
    }

    /// Fetching a message takes it off the radio, so keep it for the activity log.
    fn keep_message(&mut self, f: &[u8]) {
        if let Some((from, _, text)) = parse_message(f) {
            self.other_messages.push(format!("Message from {}: {text}", hex::encode(from)));
        } else if let Some((channel, text)) = parse_channel_message(f) {
            self.other_messages.push(format!("Message on channel {channel}: {text}"));
        }
    }

    /// Put messages that arrived during a mesh session in the activity log.
    fn log_other_messages(&mut self, log: Log) {
        for m in self.other_messages.drain(..) {
            log("info", &m);
        }
    }

    /// Read a repeater or room server over the mesh. Log in first.
    pub fn remote_read(&mut self, public_key: &str, log: Log) -> Result<McState> {
        let started = Instant::now();
        let via = self.state.as_ref().map(|s| s.node_id.clone());
        let target = self.target.clone();
        let st = self.over_mesh(public_key, |s| {
            let mut st = McState::default();
            s.read_cli_into(&mut st, log)?;
            Ok(st)
        });
        self.log_other_messages(log);
        let mut st = st?;
        if st.public_key.is_empty() {
            st.public_key = public_key.to_ascii_lowercase();
        }
        st.node_id = st.public_key.chars().take(8).collect();
        st.target = Some(target);
        st.via = via;
        st.read_at = chrono::Local::now().to_rfc3339();
        log("read", &format!("MeshCore {} over the mesh: {} settings — {:.1} s", st.kind, st.settings.len(), started.elapsed().as_secs_f32()));
        self.remotes.insert(public_key.to_ascii_lowercase(), st.clone());
        Ok(st)
    }

    pub fn remote_changes(&self, public_key: &str, plan: &McPlan) -> Result<Vec<McChange>> {
        let st = self.remotes.get(&public_key.to_ascii_lowercase()).ok_or_else(|| anyhow!("Read that radio over the mesh first"))?;
        Ok(plan_changes(st, plan))
    }

    /// Write a repeater or room server over the mesh, then read it back.
    pub fn remote_write(&mut self, public_key: &str, plan: &McPlan, log: Log) -> Result<McWriteResult> {
        let before = self.remotes.get(&public_key.to_ascii_lowercase()).cloned().ok_or_else(|| anyhow!("Read that radio over the mesh first"))?;
        let changes = plan_changes(&before, plan);
        if changes.is_empty() {
            return Ok(McWriteResult { written: 0, verified: true, mismatches: vec![], after: Some(before), restarted: false, unsaved: vec![] });
        }
        check_plan(plan, false)?;
        check_mesh_plan(&before, plan)?;
        let mut unsaved = Vec::new();
        let written = self.over_mesh(public_key, |s| s.write_cli_settings(&before, plan, &mut unsaved, log));
        self.log_other_messages(log);
        let written = written.map_err(|e| with_unsaved(e, &unsaved))?;
        let after = self.remote_read(public_key, log)?;
        let mismatches = verify(plan, &after);
        log("verify", &verify_line(changes.len(), mismatches.len(), unsaved.len(), " over the mesh"));
        let verified = mismatches.is_empty() && unsaved.is_empty();
        Ok(McWriteResult { written, verified, mismatches, after: Some(after), restarted: false, unsaved })
    }

    pub fn changes(&self, plan: &McPlan) -> Result<Vec<McChange>> {
        let st = self.state.as_ref().ok_or_else(|| anyhow!("Read the radio first"))?;
        Ok(plan_changes(st, plan))
    }

    /// The radio's own private key (hex), for a backup the user asked for. None
    /// when the firmware won't give it out. Never logged, and never asked for over
    /// the mesh. Works over USB, Bluetooth and TCP. MeshCore only answers over
    /// Bluetooth once the link is paired with a PIN and encrypted. TCP is not
    /// encrypted, so there the user has to have accepted that (`network_ok`).
    pub fn export_key(&mut self, network_ok: bool) -> Result<Option<String>> {
        self.key_may_cross(network_ok)?;
        let companion = self.state.as_ref().ok_or_else(|| anyhow!("Read the radio first"))?.kind == "companion";
        let key = if companion {
            let f = self.request(&[CMD_EXPORT_PRIVATE_KEY], &[RESP_PRIVATE_KEY, RESP_DISABLED, RESP_ERR], Duration::from_secs(4))?;
            if f[0] != RESP_PRIVATE_KEY {
                return Ok(None);
            }
            hex::encode(&f[1..])
        } else {
            reply_value(&self.cli("get prv.key")?).unwrap_or_default().to_ascii_lowercase()
        };
        Ok((key.len() == 128 && key.chars().all(|c| c.is_ascii_hexdigit())).then_some(key))
    }

    fn key_may_cross(&self, network_ok: bool) -> Result<()> {
        if self.target.crosses_network() && !network_ok {
            bail!("The radio's private key would cross the network unencrypted, so Forge didn't send it. Connect the radio by USB, or agree to it first");
        }
        Ok(())
    }

    /// Replace the radio's identity with the one in a backup, restart it, and
    /// read it again to prove it kept the key. `network_ok` as in `export_key`.
    pub fn import_key(&mut self, private_key: &str, public_key: &str, network_ok: bool, log: Log) -> Result<McState> {
        self.key_may_cross(network_ok)?;
        let companion = self.state.as_ref().ok_or_else(|| anyhow!("Read the radio first"))?.kind == "companion";
        // Checked before anything is sent: a damaged key would become a new identity.
        if !crate::identity::key_pair_ok("meshcore", private_key, public_key)? {
            bail!("The private key in the backup doesn't belong to its public key, so it wasn't written");
        }
        let key = hex::decode(private_key.trim())?;
        log("write", "Putting the radio's own identity back");
        if companion {
            let mut p = vec![CMD_IMPORT_PRIVATE_KEY];
            p.extend_from_slice(&key);
            let f = self.request(&p, &[RESP_OK, RESP_ERR, RESP_DISABLED], Duration::from_secs(6))?;
            match f[0] {
                RESP_OK => {}
                RESP_DISABLED => bail!("This firmware doesn't accept an identity from a backup"),
                _ => bail!("The radio refused the identity in the backup"),
            }
        } else {
            let r = self.cli(&format!("set prv.key {}", hex::encode(&key)))?;
            if !r.trim().starts_with("OK") {
                bail!("The radio refused the identity in the backup");
            }
        }
        // Give the radio a moment to finish saving to flash before it restarts.
        std::thread::sleep(Duration::from_millis(1500));
        self.restart(companion);
        let until = Instant::now() + Duration::from_secs(60);
        let after = loop {
            std::thread::sleep(Duration::from_secs(2));
            match self.read(log) {
                Ok(st) => break st,
                Err(e) if Instant::now() > until => return Err(e.context("The radio didn't come back after its identity was written")),
                Err(_) => {
                    self.close();
                    self.companion = None;
                }
            }
        };
        if !after.public_key.eq_ignore_ascii_case(public_key.trim()) {
            bail!("The radio restarted, but it doesn't have the identity from the backup");
        }
        log("verify", "The radio has its own identity back");
        Ok(after)
    }

    /// Restart the radio and let go of it; the next read opens it again.
    fn restart(&mut self, companion: bool) {
        if companion {
            let mut p = vec![CMD_REBOOT];
            p.extend_from_slice(b"reboot");
            let _ = self.send_frame(&p);
        } else {
            let _ = self.send_line("reboot");
        }
        std::thread::sleep(Duration::from_millis(300));
        self.close();
        self.companion = None;
    }

    pub fn write(&mut self, plan: &McPlan, log: Log) -> Result<McWriteResult> {
        let mut unsaved = Vec::new();
        let r = self.write_and_check(plan, &mut unsaved, log).map_err(|e| with_unsaved(e, &unsaved))?;
        Ok(McWriteResult { unsaved, ..r })
    }

    fn write_and_check(&mut self, plan: &McPlan, unsaved: &mut Vec<String>, log: Log) -> Result<McWriteResult> {
        let before = self.state.clone().ok_or_else(|| anyhow!("Read the radio first"))?;
        let changes = plan_changes(&before, plan);
        if changes.is_empty() {
            return Ok(McWriteResult { written: 0, verified: true, mismatches: vec![], after: Some(before), restarted: false, unsaved: vec![] });
        }
        let companion = before.kind == "companion";
        check_plan(plan, companion)?;
        let mut written = self.write_cli_settings(&before, plan, unsaved, log)?;
        if companion {
            for c in &plan.channels {
                if before.channels.iter().any(|b| b == c) {
                    continue;
                }
                let key = unb64(&c.secret)?;
                let mut p = vec![CMD_SET_CHANNEL, c.index];
                let mut name = [0u8; 32];
                let nb = c.name.as_bytes();
                name[..nb.len().min(31)].copy_from_slice(&nb[..nb.len().min(31)]);
                p.extend_from_slice(&name);
                p.extend_from_slice(&key);
                let f = self.request(&p, &[RESP_OK, RESP_ERR], Duration::from_secs(4))?;
                if f[0] != RESP_OK {
                    bail!("The radio refused channel {}", c.index);
                }
                log("write", &format!("Set channel {}", c.index));
                written += 1;
            }
            if let (Some(lat), Some(lon)) = (plan.lat, plan.lon) {
                if before.lat != Some(lat) || before.lon != Some(lon) {
                    let mut p = vec![CMD_SET_ADVERT_LATLON];
                    p.extend_from_slice(&((lat * 1e6).round() as i32).to_le_bytes());
                    p.extend_from_slice(&((lon * 1e6).round() as i32).to_le_bytes());
                    let f = self.request(&p, &[RESP_OK, RESP_ERR], Duration::from_secs(4))?;
                    if f[0] != RESP_OK {
                        bail!("The radio refused the location");
                    }
                    written += 1;
                }
            }
            if let Some(pin) = plan.ble_pin {
                if before.ble_pin != Some(pin) {
                    let mut p = vec![CMD_SET_DEVICE_PIN];
                    p.extend_from_slice(&pin.to_le_bytes());
                    let f = self.request(&p, &[RESP_OK, RESP_ERR], Duration::from_secs(4))?;
                    if f[0] != RESP_OK {
                        bail!("The radio refused the Bluetooth PIN (use 0, or six digits)");
                    }
                    written += 1;
                }
            }
        }
        // Read back before any restart: the radio reports its saved settings.
        let after = self.read(log)?;
        let mismatches = verify(plan, &after);
        let verified = mismatches.is_empty() && unsaved.is_empty();
        log("verify", &verify_line(changes.len(), mismatches.len(), unsaved.len(), ""));
        // Radio settings (frequency, bandwidth, spreading factor, coding rate) apply after a
        // restart, which would also undo anything the radio couldn't save.
        let restart = plan.settings.get("radio").is_some_and(|r| !before.settings.get("radio").is_some_and(|b| same_value(b, r)));
        if restart && verified {
            // Give the radio a moment to finish saving to flash before it restarts.
            std::thread::sleep(Duration::from_millis(1500));
            log("write", "Restarting the radio so the new radio settings take effect");
            self.restart(companion);
        }
        Ok(McWriteResult { written, verified, mismatches, after: Some(after), restarted: restart && verified, unsaved: vec![] })
    }
}

/// A contact from a RESP_CODE_CONTACT frame, if it's a repeater or room server.
/// Layout: code, public key (32), type, flags, path length, path (64), name (32),
/// last advert (u32), lat, lon, last modified.
pub fn parse_contact(f: &[u8]) -> Option<McContact> {
    if f.len() < 1 + 32 + 3 + 64 + 32 + 4 {
        return None;
    }
    let kind = match f[33] {
        ADV_TYPE_REPEATER => "repeater",
        ADV_TYPE_ROOM => "room_server",
        _ => return None,
    };
    let path_len = f[35];
    Some(McContact {
        public_key: hex::encode(&f[1..33]),
        name: cstr(&f[100..132]),
        kind: kind.into(),
        hops: (path_len != 0xFF).then_some(path_len & 0x3F),
        last_advert: u32::from_le_bytes(f[132..136].try_into().ok()?),
    })
}

/// Sender key prefix, text type and text of a received direct message.
pub fn parse_message(f: &[u8]) -> Option<([u8; 6], u8, String)> {
    let at = match f.first()? {
        &RESP_CONTACT_MSG_V3 => 4,
        &RESP_CONTACT_MSG => 1,
        _ => return None,
    };
    if f.len() < at + 12 {
        return None;
    }
    let from: [u8; 6] = f[at..at + 6].try_into().ok()?;
    let kind = f[at + 7];
    Some((from, kind, String::from_utf8_lossy(&f[at + 12..]).trim_end_matches('\0').to_string()))
}

/// Channel number and text of a received channel message.
pub fn parse_channel_message(f: &[u8]) -> Option<(u8, String)> {
    let at = match f.first()? {
        &RESP_CHANNEL_MSG_V3 => 4,
        &RESP_CHANNEL_MSG => 1,
        _ => return None,
    };
    if f.len() < at + 7 {
        return None;
    }
    Some((f[at], String::from_utf8_lossy(&f[at + 7..]).trim_end_matches('\0').to_string()))
}

/// Over the mesh, refuse changes that would cut the radio off from the mesh.
pub fn check_mesh_plan(before: &McState, plan: &McPlan) -> Result<()> {
    for k in ["radio", "path.hash.mode", "fhss"] {
        if let Some(v) = plan.settings.get(k) {
            if !before.settings.get(k).is_some_and(|b| same_value(b, v)) {
                bail!("Change {k} in person: over the mesh, the radio would drop off before Forge could check it");
            }
        }
    }
    Ok(())
}

/// Refuse plans that would write something Forge shouldn't.
pub fn check_plan(plan: &McPlan, companion: bool) -> Result<()> {
    for (k, v) in &plan.settings {
        let Some(def) = key(k) else { bail!("Forge doesn't know the setting {k}") };
        if def.read_only {
            bail!("{k} can't be changed");
        }
        if !(if companion { def.companion } else { def.cli }) {
            bail!("This radio doesn't have the setting {k}");
        }
        if v.contains('\r') || v.contains('\n') {
            bail!("{k} can't contain line breaks");
        }
        if k == "fhss" && fhss_parts(v).is_none() {
            bail!("Frequency hopping must be off, or a plan like 50,1,902.000,928.000,125.000,7,5");
        }
    }
    if !companion && !plan.channels.is_empty() {
        bail!("Channels are only on companion radios");
    }
    for c in &plan.channels {
        if unb64(&c.secret)?.len() != 16 {
            bail!("MeshCore channel keys are 128-bit (16 bytes); channel {} isn't", c.index);
        }
        if c.name.len() > 31 {
            bail!("Channel {} name is longer than 31 bytes", c.index);
        }
    }
    if let Some(pin) = plan.ble_pin {
        if pin != 0 && !(100_000..=999_999).contains(&pin) {
            bail!("The Bluetooth PIN must be 0 (random) or six digits");
        }
    }
    if plan.admin_password.as_deref().is_some_and(|p| p.is_empty() || p.len() > 15 || p.contains(' ')) {
        bail!("The admin password must be 1 to 15 characters with no spaces");
    }
    Ok(())
}

pub fn plan_changes(st: &McState, plan: &McPlan) -> Vec<McChange> {
    let mut out = Vec::new();
    let secret = |k: &str| key(k).is_some_and(|d| d.secret);
    for (k, v) in &plan.settings {
        let was = st.settings.get(k).cloned().unwrap_or_default();
        if !same_value(&was, v) {
            let (from, to) = if secret(k) { ("<hidden>".into(), "<hidden>".into()) } else { (was, v.clone()) };
            out.push(McChange { path: k.clone(), from, to });
        }
    }
    if plan.admin_password.is_some() {
        out.push(McChange { path: "admin password".into(), from: "<hidden>".into(), to: "<hidden>".into() });
    }
    for c in &plan.channels {
        let was = st.channels.iter().find(|b| b.index == c.index);
        if was.map(|w| &w.name) != Some(&c.name) {
            out.push(McChange { path: format!("channel[{}].name", c.index), from: was.map(|w| w.name.clone()).unwrap_or_default(), to: c.name.clone() });
        }
        if was.map(|w| &w.secret) != Some(&c.secret) {
            out.push(McChange { path: format!("channel[{}].secret", c.index), from: "<hidden>".into(), to: "<hidden>".into() });
        }
    }
    if let (Some(lat), Some(lon)) = (plan.lat, plan.lon) {
        if st.lat != Some(lat) || st.lon != Some(lon) {
            out.push(McChange { path: "location".into(), from: format!("{:?},{:?}", st.lat, st.lon), to: format!("{lat},{lon}") });
        }
    }
    if let Some(pin) = plan.ble_pin {
        if st.ble_pin != Some(pin) {
            out.push(McChange { path: "ble_pin".into(), from: "<hidden>".into(), to: "<hidden>".into() });
        }
    }
    out
}

/// What the plan asked for that the radio doesn't report back.
pub fn verify(plan: &McPlan, after: &McState) -> Vec<McChange> {
    let mut out = Vec::new();
    for (k, v) in &plan.settings {
        let got = after.settings.get(k).cloned().unwrap_or_default();
        if !same_value(&got, v) {
            out.push(McChange { path: k.clone(), from: got, to: v.clone() });
        }
    }
    for c in &plan.channels {
        if after.channels.iter().find(|b| b.index == c.index) != Some(c) {
            out.push(McChange { path: format!("channel[{}]", c.index), from: "<different>".into(), to: c.name.clone() });
        }
    }
    if let (Some(lat), Some(lon)) = (plan.lat, plan.lon) {
        let near = |a: Option<f64>, b: f64| a.is_some_and(|a| (a - b).abs() < 2e-6);
        if !near(after.lat, lat) || !near(after.lon, lon) {
            out.push(McChange { path: "location".into(), from: format!("{:?},{:?}", after.lat, after.lon), to: format!("{lat},{lon}") });
        }
    }
    if let Some(pin) = plan.ble_pin {
        if after.ble_pin != Some(pin) {
            out.push(McChange { path: "ble_pin".into(), from: "<hidden>".into(), to: "<hidden>".into() });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_cli_replies() {
        assert_eq!(reply_value("> 915.000,250.000,10,5").as_deref(), Some("915.000,250.000,10,5"));
        assert_eq!(reply_value("Unknown command"), None);
        assert!(reply_ok("OK - reboot to apply"));
        assert!(!reply_ok("Error, invalid radio params"));
        assert!(!reply_ok("ERROR: af must be 0-9"));
        assert!(!reply_ok("Unknown command"));
    }

    #[test]
    fn compares_values_by_meaning() {
        assert!(same_value("915.000,250.000,10,5", "915,250,10,5"));
        assert!(same_value("910.525,62.5,7,5", "910.525,62.500,7,5"));
        assert!(!same_value("915,250,10,5", "915,250,11,5"));
        assert!(same_value("ON", "on"));
        assert!(!same_value("Base", "base camp"));
    }

    #[test]
    fn plans_only_differences_and_hides_secrets() {
        let mut st = McState::default();
        st.settings.insert("name".into(), "Old".into());
        st.settings.insert("radio".into(), "915.000,250.000,10,5".into());
        st.settings.insert("guest.password".into(), "x".into());
        let mut p = McPlan::default();
        p.settings.insert("name".into(), "New".into());
        p.settings.insert("radio".into(), "915,250,10,5".into());
        p.settings.insert("guest.password".into(), "y".into());
        let c = plan_changes(&st, &p);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].path, "guest.password");
        assert_eq!(c[0].to, "<hidden>");
        assert_eq!(c[1].to, "New");
    }

    #[test]
    fn refuses_bad_plans() {
        let mut p = McPlan::default();
        p.settings.insert("public.key".into(), "00".into());
        assert!(check_plan(&p, false).is_err());
        let mut p = McPlan::default();
        p.settings.insert("name".into(), "a\rset prv.key 00".into());
        assert!(check_plan(&p, false).is_err());
        let p = McPlan { channels: vec![McChannel { index: 1, name: "Team".into(), secret: b64(&[1; 32]) }], ..Default::default() };
        assert!(check_plan(&p, true).is_err());
        let p = McPlan { ble_pin: Some(1234), ..Default::default() };
        assert!(check_plan(&p, true).is_err());
        let p = McPlan { channels: vec![McChannel { index: 1, name: "Team".into(), secret: b64(&[1; 16]) }], ..Default::default() };
        assert!(check_plan(&p, true).is_ok());
        assert!(check_plan(&p, false).is_err());
    }

    /// A pretend repeater on a TCP socket that behaves like the firmware's
    /// serial command line: echoes what it's sent, answers `  -> reply`.
    fn fake_repeater() -> (std::net::SocketAddr, std::sync::Arc<std::sync::Mutex<BTreeMap<String, String>>>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let prefs: BTreeMap<String, String> = [
            ("name", "Ridge Rptr"),
            ("radio", "910.525,62.500,7,5"),
            ("tx", "22"),
            ("advert.interval", "120"),
            ("guest.password", "guest"),
            ("role", "repeater"),
            ("public.key", "ABCDEF0123456789"),
        ]
        .into_iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect();
        let shared = std::sync::Arc::new(std::sync::Mutex::new(prefs));
        let p = shared.clone();
        std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut line = Vec::new();
            let mut b = [0u8; 256];
            loop {
                let Ok(n) = c.read(&mut b) else { return };
                if n == 0 {
                    return;
                }
                for &ch in &b[..n] {
                    if ch == b'\n' {
                        continue;
                    }
                    let _ = c.write_all(&[ch]);
                    if ch != b'\r' {
                        line.push(ch);
                        continue;
                    }
                    let cmd = String::from_utf8_lossy(&line).to_string();
                    line.clear();
                    let mut prefs = p.lock().unwrap();
                    let reply = if cmd == "ver" {
                        "v1.18.0-81dbae5 (Build: 15-Oct-2026)".to_string()
                    } else if cmd == "board" {
                        "Heltec V3".to_string()
                    } else if let Some(k) = cmd.strip_prefix("get ") {
                        prefs.get(k).map(|v| format!("> {v}")).unwrap_or_else(|| "??: get".into())
                    } else if let Some(rest) = cmd.strip_prefix("set ") {
                        let (k, v) = rest.split_once(' ').unwrap_or((rest, ""));
                        let hopping = prefs.get("fhss").is_some_and(|f| !f.ends_with(" off"));
                        if k == "tx" && v.parse::<i32>().unwrap_or(99) > 22 {
                            "Error, max 22".into()
                        } else if k == "fhss.key" && prefs.contains_key("fhss.key") {
                            // Like the firmware: a key goes in but only its check code comes out.
                            if v == "off" {
                                prefs.insert(k.into(), "off".into());
                                "OK - FHSS key off".into()
                            } else {
                                let check = format!("on check={}", &v[..4]);
                                prefs.insert(k.into(), check.clone());
                                format!("OK - FHSS key {check}")
                            }
                        } else if k == "radio" && hopping {
                            "Err - use set fhss off before changing radio".into()
                        } else if k == "fhss" {
                            // Like the firmware: keep the plan, report the mode and a changing status.
                            let Some(now) = prefs.get("fhss").cloned() else { return };
                            let saved = now.split(' ').next().unwrap_or("").to_string();
                            let (plan, mode) = match v {
                                "off" | "auto" | "follow" | "leader" => (saved, v),
                                p if p.split(',').count() == 7 => (p.to_string(), "auto"),
                                _ => (String::new(), ""),
                            };
                            if plan.is_empty() {
                                "Err - set fhss count,[orderSeed,[spacingSeed,]]lowMHz,highMHz,bwKHz,sf,cr or default|auto|leader|follow|off".into()
                            } else if plan.starts_with("200,") {
                                "Err - unsupported radio plan".into()
                            } else if mode == "off" {
                                prefs.insert("fhss".into(), format!("{plan} off"));
                                format!("OK - FHSS off{}", if prefs.contains_key("disk.full") { ", but not saved" } else { "" })
                            } else {
                                let lock = if mode == "leader" { "leader" } else { "search" };
                                prefs.insert("fhss".into(), format!("{plan} {mode} {lock} slot=0 hz=902260000 radio2=off"));
                                format!("OK - FHSS {mode}{}", if prefs.contains_key("disk.full") { ", but not saved" } else { "" })
                            }
                        } else {
                            prefs.insert(k.into(), v.into());
                            "OK".into()
                        }
                    } else if cmd.starts_with("password ") {
                        "password now: ****".into()
                    } else if cmd.is_empty() {
                        String::new()
                    } else {
                        "Unknown command".into()
                    };
                    let _ = c.write_all(b"\n");
                    // Commands a custom firmware might add.
                    if cmd == "sparkle list" {
                        let _ = c.write_all(b"\x1b[32mpattern 1: rainbow\x1b[0m\r\n");
                        std::thread::sleep(Duration::from_millis(200));
                        let _ = c.write_all(b"pattern 2: glitter\r\n  -> 2 patterns\r\n");
                        continue;
                    }
                    if cmd == "sparkle quietly" {
                        continue;
                    }
                    if cmd == "sparkle prompt" {
                        let _ = c.write_all(b"ready>");
                        continue;
                    }
                    if cmd == "reboot" {
                        return;
                    }
                    if !reply.is_empty() {
                        let _ = c.write_all(format!("  -> {reply}\r\n").as_bytes());
                    }
                }
            }
        });
        (addr, shared)
    }

    #[test]
    fn reads_hopping_status_as_a_setting() {
        let plan = "50,1,902.000,928.000,125.000,7,5";
        assert_eq!(fhss_value(&format!("{plan} off")).as_deref(), Some("off"));
        assert_eq!(fhss_value(&format!("{plan} auto locked slot=3 hz=912140000 radio2=off")).as_deref(), Some(plan));
        assert_eq!(fhss_value(&format!("{plan} follow search slot=0 hz=902260000 radio2=off")), Some(format!("{plan} follow")));
        assert_eq!(fhss_value(&format!("{plan} leader leader slot=9 hz=1 radio2=off")), Some(format!("{plan} leader")));
        assert_eq!(fhss_value("50,123,42,902.000,928.000,125.000,7,5 off").as_deref(), Some("off"));
        // Firmware without hopping, or a reply that isn't a status.
        for other in ["", "off", "FHSS unsupported", "910.525,62.500,7,5 off", &format!("{plan} sideways")] {
            assert_eq!(fhss_value(other), None, "{other}");
        }
        assert_eq!(fhss_parts("OFF"), Some(("off", None)));
        assert_eq!(fhss_parts(plan), Some((plan, None)));
        assert_eq!(fhss_parts(&format!("{plan} leader")), Some((plan, Some("leader"))));
        for bad in ["on", "auto", "50,902,928", &format!("{plan} auto"), &format!("{plan} leader extra"), "50,x,902,928,125,7,5"] {
            assert_eq!(fhss_parts(bad), None, "{bad}");
        }
        assert!(!reply_ok("Err - use set fhss off before changing radio"));
    }

    #[test]
    fn sets_the_hopping_key_without_ever_showing_it() {
        let (addr, prefs) = fake_repeater();
        prefs.lock().unwrap().insert("fhss".into(), "64,1,902.000,928.000,125.000,7,5 off".into());
        let mut s = McSession::new(Target::Tcp { host: addr.ip().to_string(), port: Some(addr.port()) });
        let logged = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let l2 = logged.clone();
        let log: Log = &move |a: &str, b: &str| l2.lock().unwrap().push_str(&format!("{a} {b}\n"));
        // Hopping firmware from before keys: no key state, and setting one is refused.
        assert_eq!(s.read(log).unwrap().hop_key, None);
        let k = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
        assert!(s.set_hop_key(k, log).unwrap_err().to_string().contains("3.3"));

        prefs.lock().unwrap().insert("fhss.key".into(), "off".into());
        let st = s.read(log).unwrap();
        assert_eq!(st.hop_key.as_deref(), Some("off"));
        assert!(!st.settings.contains_key("fhss.key"), "a backup or kit must not carry it");
        assert_eq!(s.set_hop_key(&k.to_uppercase(), log).unwrap().hop_key.as_deref(), Some("a1b2"));
        for bad in ["", "new", "a1b2", "zz b2c3d4e5f60718293a4b5c6d7e8f90"] {
            let e = s.set_hop_key(bad, log).unwrap_err().to_string();
            assert!(e.contains("32 characters"), "{e}");
        }
        assert_eq!(s.set_hop_key("off", log).unwrap().hop_key.as_deref(), Some("off"));
        assert!(!logged.lock().unwrap().contains(k), "the key was logged");
    }

    #[test]
    fn turns_hopping_on_and_off_around_the_radio_settings() {
        let (addr, prefs) = fake_repeater();
        let plan50 = "50,1,902.000,928.000,125.000,7,5";
        prefs.lock().unwrap().insert("fhss".into(), "64,1,902.000,928.000,125.000,7,5 off".into());
        let mut s = McSession::new(Target::Tcp { host: addr.ip().to_string(), port: Some(addr.port()) });
        let log: Log = &|_, _| {};
        let st = s.read(log).unwrap();
        assert_eq!(st.settings["fhss"], "off");

        // Hopping on together with new radio settings: the radio settings go first.
        let mut plan = McPlan::default();
        plan.settings.insert("fhss".into(), format!("{plan50} leader"));
        plan.settings.insert("radio".into(), "915.000,125,7,5".into());
        let r = s.write(&plan, log).unwrap();
        assert!(r.verified, "{:?}", r.mismatches);
        assert_eq!(r.written, 2);
        assert!(prefs.lock().unwrap()["fhss"].starts_with(&format!("{plan50} leader leader ")));
        assert_eq!(prefs.lock().unwrap()["radio"], "915.000,125,7,5");
    }

    #[test]
    fn says_when_the_radio_could_not_save_hopping() {
        let (addr, prefs) = fake_repeater();
        let plan50 = "50,1,902.000,928.000,125.000,7,5";
        prefs.lock().unwrap().insert("fhss".into(), "64,1,902.000,928.000,125.000,7,5 off".into());
        prefs.lock().unwrap().insert("disk.full".into(), "yes".into());
        let mut s = McSession::new(Target::Tcp { host: addr.ip().to_string(), port: Some(addr.port()) });
        let logged = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let l2 = logged.clone();
        let log: Log = &move |a: &str, b: &str| l2.lock().unwrap().push_str(&format!("{a} {b}\n"));
        s.read(log).unwrap();

        // The radio uses the plan, so it reads back fine, but it isn't done. The
        // restart for the radio settings is held back: it would undo the plan.
        let mut plan = McPlan::default();
        plan.settings.insert("fhss".into(), format!("{plan50} leader"));
        plan.settings.insert("radio".into(), "915.000,125,7,5".into());
        let r = s.write(&plan, log).unwrap();
        assert!(r.mismatches.is_empty(), "{:?}", r.mismatches);
        assert_eq!(r.unsaved, ["fhss"]);
        assert!(!r.verified && !r.restarted);
        assert!(logged.lock().unwrap().contains("couldn't save 1 of them"));
        assert!(!logged.lock().unwrap().contains("matches"));

        // Turning it off can fail to save too: it would hop again after a restart.
        let mut off = McPlan::default();
        off.settings.insert("fhss".into(), "off".into());
        let r = s.write(&off, log).unwrap();
        assert_eq!((r.verified, r.unsaved), (false, vec!["fhss".to_string()]));

        // A later refusal must not hide that turning it off wasn't saved.
        prefs.lock().unwrap().insert("fhss".into(), format!("{plan50} auto locked slot=3 hz=912140000 radio2=off"));
        s.read(log).unwrap();
        off.settings.insert("tx".into(), "30".into());
        let e = s.write(&off, log).unwrap_err().to_string();
        assert!(e.contains("refused tx") && e.contains("(not saved: fhss)"), "{e}");
        s.read(log).unwrap();

        // Once the radio can save again, the same change is verified.
        prefs.lock().unwrap().remove("disk.full");
        plan.settings.remove("radio");
        let r = s.write(&plan, log).unwrap();
        assert!(r.verified && r.unsaved.is_empty());
    }

    #[test]
    fn turns_hopping_off_before_changing_the_radio() {
        let (addr, prefs) = fake_repeater();
        let plan50 = "50,1,902.000,928.000,125.000,7,5";
        prefs.lock().unwrap().insert("fhss".into(), format!("{plan50} auto locked slot=3 hz=912140000 radio2=off"));
        let mut s = McSession::new(Target::Tcp { host: addr.ip().to_string(), port: Some(addr.port()) });
        let log: Log = &|_, _| {};
        assert_eq!(s.read(log).unwrap().settings["fhss"], plan50);

        // A radio change alone is refused while hopping, and says why.
        let mut radio = McPlan::default();
        radio.settings.insert("radio".into(), "915.000,125,7,5".into());
        let e = s.write(&radio, log).unwrap_err().to_string();
        assert!(e.contains("set fhss off"), "{e}");
        assert_eq!(prefs.lock().unwrap()["radio"], "910.525,62.500,7,5");

        // A plan the radio can't use is reported, not written.
        let mut bad = McPlan::default();
        bad.settings.insert("fhss".into(), "200,1,902.000,928.000,125.000,7,5".into());
        let e = s.write(&bad, log).unwrap_err().to_string();
        assert!(e.contains("refused frequency hopping") && e.contains("unsupported radio plan"), "{e}");

        // Off and the radio change together: off goes first.
        radio.settings.insert("fhss".into(), "off".into());
        let r = s.write(&radio, log).unwrap();
        assert!(r.verified, "{:?}", r.mismatches);
        assert_eq!(prefs.lock().unwrap()["fhss"], format!("{plan50} off"));
        assert_eq!(prefs.lock().unwrap()["radio"], "915.000,125,7,5");
    }

    #[test]
    fn refuses_hopping_plans_it_should_not_send() {
        let mut p = McPlan::default();
        p.settings.insert("fhss".into(), "on".into());
        assert!(check_plan(&p, true).unwrap_err().to_string().contains("Frequency hopping"));
        p.settings.insert("fhss".into(), "50,1,902.000,928.000,125.000,7,5".into());
        check_plan(&p, true).unwrap();
        check_plan(&p, false).unwrap();
        // Over the mesh the radio would hop away before Forge could check it.
        let mut st = McState::default();
        st.settings.insert("fhss".into(), "off".into());
        assert!(check_mesh_plan(&st, &p).unwrap_err().to_string().contains("in person"));
    }

    #[test]
    fn runs_any_command_and_shows_everything_it_prints() {
        let (addr, _) = fake_repeater();
        let mut s = McSession::new(Target::Tcp { host: "127.0.0.1".into(), port: Some(addr.port()) });
        let logged = std::sync::Mutex::new(String::new());
        let log = |_: &str, m: &str| logged.lock().unwrap().push_str(&format!("{m}\n"));
        s.read(&log).unwrap();
        let reply = |t: &str| McReply { status: "reply", text: t.into() };
        // Several lines, colour codes, and a pause in the middle.
        assert_eq!(s.run_command(" sparkle list ", false, &log).unwrap(), reply("pattern 1: rainbow\npattern 2: glitter\n2 patterns"));
        assert_eq!(s.run_command("sparkle prompt", false, &log).unwrap(), reply("ready>"));
        assert_eq!(s.run_command("sparkle quietly", false, &log).unwrap(), McReply { status: "silent", text: String::new() });
        assert_eq!(s.run_command("nonsense", false, &log).unwrap(), reply("Unknown command"));
        // Forge's own reads still line up afterwards.
        assert_eq!(s.read(&log).unwrap().settings["name"], "Ridge Rptr");

        // Values stay out of the log.
        s.run_command("password hunter22", false, &log).unwrap();
        s.run_command("set guest.password letmein", false, &log).unwrap();
        s.run_command("sparkle.key abc123", false, &log).unwrap();
        let l = logged.lock().unwrap().clone();
        assert!(l.contains("Sent \"password …\"") && l.contains("Sent \"set guest.password …\""), "{l}");
        for secret in ["hunter22", "letmein", "abc123"] {
            assert!(!l.contains(secret), "{secret} was logged");
        }

        for bad in ["", "  ", "a\rset prv.key 00", &"x".repeat(MAX_COMMAND + 1)] {
            assert!(s.run_command(bad, false, &log).is_err(), "{bad:?}");
        }
        assert!(s.run_command("get prv.key", false, &log).unwrap_err().to_string().contains("unencrypted"));
        // A restart drops the link, and that isn't an error.
        assert_eq!(s.run_command("reboot", false, &log).unwrap().status, "disconnected");
    }

    #[test]
    fn runs_commands_on_a_companion_and_once_over_the_mesh() {
        let (addr, prefs, rkey) = fake_companion_with_repeater();
        let mut s = McSession::new(Target::Tcp { host: "127.0.0.1".into(), port: Some(addr.port()) });
        let log = |_: &str, _: &str| {};
        s.read(&log).unwrap();
        assert_eq!(s.run_command("sparkle on", false, &log).unwrap(), McReply { status: "reply", text: "sparkling\nat 50%".into() });
        assert_eq!(s.run_command("sparkle off", false, &log).unwrap().status, "refused");

        let pk = hex::encode(rkey);
        assert!(s.remote_command(&pk, "sparkle count", &log).unwrap_err().to_string().contains("Read that radio"));
        s.login(&pk, "adminpw", &log).unwrap();
        s.remote_read(&pk, &log).unwrap();
        // A late reply to something else is waiting; it isn't taken for this command's.
        s.send_frame(&[&[CMD_SEND_TXT_MSG, TXT_TYPE_CLI_DATA, 0, 0, 0, 0, 0][..], &rkey[..6], b"get name"].concat()).unwrap();
        assert_eq!(s.remote_command(&pk, "sparkle count", &log).unwrap().text, "ran 1");
        assert_eq!(prefs.lock().unwrap()["runs"], "1", "sent once");
    }

    #[test]
    fn reads_channel_messages_so_they_can_be_logged() {
        let mut f = vec![RESP_CHANNEL_MSG_V3, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0];
        f.extend_from_slice(b"Someone: hi");
        assert_eq!(parse_channel_message(&f), Some((2, "Someone: hi".into())));
        assert_eq!(parse_channel_message(&f[..8]), None);
        assert_eq!(parse_channel_message(&[RESP_CONTACT_MSG_V3; 20]), None);
    }

    #[test]
    fn reads_and_writes_a_command_line_repeater() {
        let (addr, prefs) = fake_repeater();
        let mut s = McSession::new(Target::Tcp { host: "127.0.0.1".into(), port: Some(addr.port()) });
        let log = |_: &str, _: &str| {};
        let st = s.read(&log).unwrap();
        assert_eq!(st.kind, "repeater");
        assert_eq!(st.firmware, "v1.18.0-81dbae5");
        assert_eq!(st.settings["name"], "Ridge Rptr");
        assert_eq!(st.node_id, "abcdef01");

        let mut plan = McPlan::default();
        plan.settings.insert("name".into(), "Ridge Two".into());
        plan.settings.insert("radio".into(), "910.525,62.5,7,5".into()); // same value, written differently
        plan.settings.insert("guest.password".into(), "newguest".into());
        plan.admin_password = Some("s3cret".into());
        let ch = s.changes(&plan).unwrap();
        assert_eq!(ch.len(), 3, "{ch:?}");
        let r = s.write(&plan, &log).unwrap();
        assert!(r.verified, "{:?}", r.mismatches);
        assert!(!r.restarted, "radio didn't change, so no restart");
        assert_eq!(prefs.lock().unwrap()["name"], "Ridge Two");
        assert_eq!(prefs.lock().unwrap()["guest.password"], "newguest");

        let mut bad = McPlan::default();
        bad.settings.insert("tx".into(), "30".into());
        let e = s.write(&bad, &log).unwrap_err().to_string();
        assert!(e.contains("refused tx"), "{e}");
    }

    /// A pretend companion radio on a TCP socket that can reach one pretend
    /// repeater over "the mesh": login, command messages, the message queue.
    fn fake_companion_with_repeater() -> (std::net::SocketAddr, std::sync::Arc<std::sync::Mutex<BTreeMap<String, String>>>, [u8; 32]) {
        use std::io::{Read, Write};
        let rkey: [u8; 32] = std::array::from_fn(|i| 0xA0 + i as u8);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let prefs: BTreeMap<String, String> = [
            ("name", "Hill Rptr"),
            ("radio", "910.525,62.500,7,5"),
            ("tx", "22"),
            ("advert.interval", "120"),
            ("role", "repeater"),
            ("public.key", &hex::encode(rkey)),
        ]
        .into_iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect();
        let shared = std::sync::Arc::new(std::sync::Mutex::new(prefs));
        let p = shared.clone();
        std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let send = |c: &mut std::net::TcpStream, f: &[u8]| {
                let mut o = vec![b'>', f.len() as u8, (f.len() >> 8) as u8];
                o.extend_from_slice(f);
                let _ = c.write_all(&o);
            };
            let mut buf = Vec::new();
            let mut queue: std::collections::VecDeque<Vec<u8>> = Default::default();
            let mut admin = false;
            let mut b = [0u8; 512];
            loop {
                let Ok(n) = c.read(&mut b) else { return };
                if n == 0 {
                    return;
                }
                buf.extend_from_slice(&b[..n]);
                while buf.len() >= 3 && buf[0] == b'<' {
                    let len = buf[1] as usize | (buf[2] as usize) << 8;
                    if buf.len() < 3 + len {
                        break;
                    }
                    let f: Vec<u8> = buf[3..3 + len].to_vec();
                    buf.drain(..3 + len);
                    match f[0] {
                        CMD_DEVICE_QUERY => {
                            let mut r = vec![RESP_DEVICE_INFO, 14, 0, 0, 0, 0, 0, 0];
                            r.extend_from_slice(&[0u8; 72]);
                            send(&mut c, &r);
                        }
                        CMD_APP_START => {
                            let mut r = vec![RESP_SELF_INFO, 1, 22, 22];
                            r.extend_from_slice(&[0x11; 32]);
                            r.extend_from_slice(&[0u8; 30]);
                            send(&mut c, &r);
                        }
                        CMD_RUN_CLI_COMMAND if &f[1..] == b"sparkle on" => {
                            let mut r = vec![RESP_CLI_REPLY];
                            r.extend_from_slice(b"sparkling\nat 50%");
                            send(&mut c, &r);
                        }
                        CMD_RUN_CLI_COMMAND => send(&mut c, &[RESP_ERR, 1]),
                        CMD_GET_CONTACTS => {
                            send(&mut c, &[RESP_CONTACTS_START, 2, 0, 0, 0]);
                            for (key, kind, name) in [(rkey, ADV_TYPE_REPEATER, "Hill Rptr"), ([0x22; 32], 1u8, "Someone")] {
                                let mut r = vec![RESP_CONTACT];
                                r.extend_from_slice(&key);
                                r.extend_from_slice(&[kind, 0, 2]);
                                r.extend_from_slice(&[0u8; 64]);
                                let mut nm = [0u8; 32];
                                nm[..name.len()].copy_from_slice(name.as_bytes());
                                r.extend_from_slice(&nm);
                                r.extend_from_slice(&[0u8; 16]);
                                send(&mut c, &r);
                            }
                            send(&mut c, &[RESP_END_OF_CONTACTS, 0, 0, 0, 0]);
                        }
                        CMD_SEND_LOGIN => {
                            send(&mut c, &[RESP_SENT, 0, 1, 2, 3, 4, 0xE8, 3, 0, 0]);
                            let ok = &f[33..] == b"adminpw";
                            admin = ok;
                            let mut r = vec![if ok { PUSH_LOGIN_SUCCESS } else { PUSH_LOGIN_FAIL }, ok as u8];
                            r.extend_from_slice(&rkey[..6]);
                            send(&mut c, &r);
                        }
                        CMD_SEND_TXT_MSG => {
                            send(&mut c, &[RESP_SENT, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
                            // An unrelated chat message arrives first, then the reply.
                            let mut chat = vec![RESP_CONTACT_MSG_V3, 0, 0, 0];
                            chat.extend_from_slice(&[0x22; 6]);
                            chat.extend_from_slice(&[0xFF, 0, 0, 0, 0, 0]);
                            chat.extend_from_slice(b"hello");
                            queue.push_back(chat);
                            if admin && f[7..13] == rkey[..6] {
                                let cmd = String::from_utf8_lossy(&f[13..]).to_string();
                                let mut prefs = p.lock().unwrap();
                                let reply = if cmd == "ver" {
                                    "v1.19.0-abc (Build: 1-Dec-2026)".to_string()
                                } else if cmd == "board" {
                                    "RAK4631".into()
                                } else if let Some(k) = cmd.strip_prefix("get ") {
                                    prefs.get(k).map(|v| format!("> {v}")).unwrap_or_else(|| "??: get".into())
                                } else if let Some(rest) = cmd.strip_prefix("set ") {
                                    let (k, v) = rest.split_once(' ').unwrap_or((rest, ""));
                                    prefs.insert(k.into(), v.into());
                                    "OK".into()
                                } else if cmd == "sparkle count" {
                                    let n = prefs.get("runs").map_or(0, |v| v.parse::<u32>().unwrap()) + 1;
                                    prefs.insert("runs".into(), n.to_string());
                                    format!("ran {n}")
                                } else {
                                    "Unknown command".into()
                                };
                                let mut m = vec![RESP_CONTACT_MSG_V3, 0, 0, 0];
                                m.extend_from_slice(&rkey[..6]);
                                m.extend_from_slice(&[2, TXT_TYPE_CLI_DATA, 0, 0, 0, 0]);
                                m.extend_from_slice(reply.as_bytes());
                                queue.push_back(m);
                            }
                            send(&mut c, &[PUSH_MSG_WAITING]);
                        }
                        CMD_SYNC_NEXT_MESSAGE => match queue.pop_front() {
                            Some(m) => send(&mut c, &m),
                            None => send(&mut c, &[RESP_NO_MORE_MESSAGES]),
                        },
                        _ => send(&mut c, &[RESP_ERR, 1]),
                    }
                }
            }
        });
        (addr, shared, rkey)
    }

    #[test]
    fn programs_a_repeater_over_the_mesh() {
        let (addr, prefs, rkey) = fake_companion_with_repeater();
        let mut s = McSession::new(Target::Tcp { host: "127.0.0.1".into(), port: Some(addr.port()) });
        let seen = std::sync::Mutex::new(Vec::<String>::new());
        let log = |_: &str, m: &str| seen.lock().unwrap().push(m.to_string());
        let me = s.read(&log).unwrap();
        assert_eq!(me.kind, "companion");

        let list = s.contacts().unwrap();
        assert_eq!(list.len(), 1, "only repeaters and room servers: {list:?}");
        assert_eq!(list[0].name, "Hill Rptr");
        assert_eq!(list[0].hops, Some(2));
        let pk = list[0].public_key.clone();
        assert_eq!(pk, hex::encode(rkey));

        let e = s.login(&pk, "wrong", &log).unwrap_err().to_string();
        assert!(e.contains("Wrong password"), "{e}");
        s.login(&pk, "adminpw", &log).unwrap();

        let st = s.remote_read(&pk, &log).unwrap();
        assert_eq!(st.kind, "repeater");
        assert_eq!(st.firmware, "v1.19.0-abc");
        assert_eq!(st.settings["name"], "Hill Rptr");
        assert_eq!(st.via.as_deref(), Some("11111111"));
        assert!(seen.lock().unwrap().iter().any(|m| m == "Message from 222222222222: hello"), "chat messages go to the log");

        let mut plan = McPlan::default();
        plan.settings.insert("name".into(), "Hill Two".into());
        plan.settings.insert("advert.interval".into(), "240".into());
        assert_eq!(s.remote_changes(&pk, &plan).unwrap().len(), 2);
        let r = s.remote_write(&pk, &plan, &log).unwrap();
        assert!(r.verified, "{:?}", r.mismatches);
        assert_eq!(r.written, 2);
        assert_eq!(prefs.lock().unwrap()["name"], "Hill Two");

        let mut radio = McPlan::default();
        radio.settings.insert("radio".into(), "869.525,250,11,5".into());
        let e = s.remote_write(&pk, &radio, &log).unwrap_err().to_string();
        assert!(e.contains("in person"), "{e}");
        assert_eq!(prefs.lock().unwrap()["radio"], "910.525,62.500,7,5");
    }

    /// A pretend radio that keeps its identity across restarts (each connection
    /// is one boot). `companion` picks which firmware it answers as; `gives`
    /// is whether the firmware hands out and takes private keys.
    fn fake_identity_radio(companion: bool, gives: bool, private: &str, public: &str) -> (std::net::SocketAddr, std::sync::Arc<std::sync::Mutex<(String, String)>>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let shared = std::sync::Arc::new(std::sync::Mutex::new((private.to_string(), public.to_string())));
        let id = shared.clone();
        // Public keys this pretend radio can "work out" from a private one.
        let known: BTreeMap<String, String> = (1u8..4).map(|n| crate::identity::tests::meshcore_pair([n; 32])).collect();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let mut c = c.unwrap();
                let mut buf: Vec<u8> = Vec::new();
                let mut b = [0u8; 512];
                'boot: loop {
                    let n = match c.read(&mut b) {
                        Ok(n) if n > 0 => n,
                        _ => break,
                    };
                    if !companion {
                        for &ch in &b[..n] {
                            let _ = c.write_all(&[ch]);
                            if ch != b'\r' {
                                buf.push(ch);
                                continue;
                            }
                            let cmd = String::from_utf8_lossy(&buf).to_string();
                            buf.clear();
                            let mut k = id.lock().unwrap();
                            let reply = match cmd.as_str() {
                                "ver" => "v1.18.0-81dbae5 (Build: 15-Oct-2026)".to_string(),
                                "board" => "Heltec V3".into(),
                                "get role" => "> repeater".into(),
                                "get name" => "> Ridge Rptr".into(),
                                "get public.key" => format!("> {}", k.1.to_uppercase()),
                                "get prv.key" if gives => format!("> {}", k.0.to_uppercase()),
                                "reboot" => break 'boot,
                                c if c.starts_with("set prv.key ") => {
                                    let p = c[12..].to_string();
                                    let public = known[&p].clone();
                                    *k = (p, public.clone());
                                    format!("OK, reboot to apply! New pubkey: {public}")
                                }
                                _ => "Unknown command".into(),
                            };
                            let _ = c.write_all(format!("\n  -> {reply}\r\n").as_bytes());
                        }
                        continue;
                    }
                    buf.extend_from_slice(&b[..n]);
                    while buf.len() >= 3 && buf[0] == b'<' {
                        let len = buf[1] as usize | (buf[2] as usize) << 8;
                        if buf.len() < 3 + len {
                            break;
                        }
                        let f: Vec<u8> = buf[3..3 + len].to_vec();
                        buf.drain(..3 + len);
                        let mut k = id.lock().unwrap();
                        let out = match f[0] {
                            CMD_DEVICE_QUERY => {
                                let mut o = vec![RESP_DEVICE_INFO];
                                o.resize(80, 0);
                                o[1] = MIN_CLI_PROTOCOL;
                                o
                            }
                            CMD_APP_START => {
                                let mut o = vec![RESP_SELF_INFO, 1, 22, 22];
                                o.extend(hex::decode(&k.1).unwrap());
                                o.resize(58, 0);
                                o
                            }
                            CMD_EXPORT_PRIVATE_KEY if gives => {
                                let mut o = vec![RESP_PRIVATE_KEY];
                                o.extend(hex::decode(&k.0).unwrap());
                                o
                            }
                            CMD_IMPORT_PRIVATE_KEY if gives => {
                                let p = hex::encode(&f[1..]);
                                let public = known[&p].clone();
                                *k = (p, public);
                                vec![RESP_OK]
                            }
                            CMD_EXPORT_PRIVATE_KEY | CMD_IMPORT_PRIVATE_KEY => vec![RESP_DISABLED],
                            CMD_REBOOT => break 'boot,
                            _ => vec![RESP_ERR, 1],
                        };
                        let mut w = vec![b'>', out.len() as u8, 0];
                        w.extend(out);
                        let _ = c.write_all(&w);
                    }
                }
            }
        });
        (addr, shared)
    }

    #[test]
    fn backs_up_and_puts_back_an_identity() {
        let (old_private, old_public) = crate::identity::tests::meshcore_pair([1; 32]);
        let (new_private, new_public) = crate::identity::tests::meshcore_pair([2; 32]);
        for companion in [true, false] {
            let (addr, radio) = fake_identity_radio(companion, true, &old_private, &old_public);
            let mut s = McSession::new(Target::Tcp { host: addr.ip().to_string(), port: Some(addr.port()) });
            let said = std::sync::Mutex::new(String::new());
            let log = |_: &str, m: &str| said.lock().unwrap().push_str(m);
            assert_eq!(s.read(&log).unwrap().public_key, old_public);
            let kept = s.export_key(true).unwrap().expect("the radio gives out its key");
            assert_eq!(kept, old_private);

            // A full install gives the radio a new identity; the backup puts the old one back.
            *radio.lock().unwrap() = (new_private.clone(), new_public.clone());
            assert_eq!(s.read(&log).unwrap().public_key, new_public);
            assert_eq!(s.import_key(&kept, &old_public, true, &log).unwrap().public_key, old_public);
            assert_eq!(*radio.lock().unwrap(), (old_private.clone(), old_public.clone()));

            // A key that doesn't belong to the backup's public key never reaches the radio.
            assert!(s.import_key(&new_private, &old_public, true, &log).is_err());
            assert_eq!(radio.lock().unwrap().0, old_private);
            assert!(!said.lock().unwrap().contains(&old_private[..16]), "keys never go into the log");
        }
    }

    #[test]
    fn a_key_crosses_the_network_only_when_agreed() {
        let (old_private, old_public) = crate::identity::tests::meshcore_pair([1; 32]);
        let (new_private, new_public) = crate::identity::tests::meshcore_pair([2; 32]);
        for companion in [true, false] {
            let (addr, radio) = fake_identity_radio(companion, true, &old_private, &old_public);
            let mut s = McSession::new(Target::Tcp { host: addr.ip().to_string(), port: Some(addr.port()) });
            s.read(&|_, _| {}).unwrap();
            assert!(s.export_key(false).unwrap_err().to_string().contains("unencrypted"));
            assert!(s.import_key(&new_private, &new_public, false, &|_, _| {}).unwrap_err().to_string().contains("unencrypted"));
            assert_eq!(radio.lock().unwrap().0, old_private, "the radio was left alone");
            assert_eq!(s.export_key(true).unwrap(), Some(old_private.clone()));
        }
        // Only TCP is a network: a cable and a paired Bluetooth link don't need asking.
        for (t, asks) in [
            (Target::Serial { port: "x".into() }, false),
            (Target::Ble { id: "x".into(), name: "x".into() }, false),
            (Target::Tcp { host: "x".into(), port: None }, true),
        ] {
            assert_eq!(McSession::new(t).key_may_cross(false).is_err(), asks);
        }
    }

    #[test]
    fn says_when_the_firmware_keeps_its_key_to_itself() {
        let (private, public) = crate::identity::tests::meshcore_pair([1; 32]);
        for companion in [true, false] {
            let (addr, _) = fake_identity_radio(companion, false, &private, &public);
            let mut s = McSession::new(Target::Tcp { host: addr.ip().to_string(), port: Some(addr.port()) });
            s.read(&|_, _| {}).unwrap();
            assert_eq!(s.export_key(true).unwrap(), None);
        }
    }
}
