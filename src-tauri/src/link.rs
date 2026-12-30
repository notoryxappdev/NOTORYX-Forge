//! The byte link to a radio: USB serial or TCP, with Meshtastic stream framing.
//!
//! Every frame is `0x94 0xC3 <len hi> <len lo> <protobuf>`. Anything else on the
//! wire (the radio's own debug text) is passed to the log and skipped.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::Serialize;

const START1: u8 = 0x94;
const START2: u8 = 0xC3;
const MAX_FRAME: usize = 512;

#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    Serial { port: String },
    Tcp { host: String, port: Option<u16> },
    /// A Bluetooth LE radio found by a scan.
    Ble { id: String, name: String },
}

impl Target {
    /// Whether anyone on the network between here and the radio can read what is
    /// sent. TCP is a plain socket: neither firmware offers encryption on it. USB
    /// is a cable. Bluetooth is encrypted once paired, and both firmwares refuse
    /// unpaired access, except Meshtastic set to pair with no PIN; that shows in
    /// the radio's settings, so the interface checks it (`openLink` in keyGuard.ts).
    pub fn crosses_network(&self) -> bool {
        matches!(self, Target::Tcp { .. })
    }

    pub fn label(&self) -> String {
        match self {
            Target::Serial { port } => port.clone(),
            Target::Tcp { host, port } => format!("{host}:{}", port.unwrap_or(4403)),
            Target::Ble { id, name } => format!("{name} (Bluetooth {})", id.chars().rev().take(5).collect::<String>().chars().rev().collect::<String>()),
        }
    }
}

pub(crate) trait Wire: Read + Write + Send {
    fn set_wait(&mut self, d: Duration) -> std::io::Result<()>;
}

struct SerialWire(Box<dyn serialport::SerialPort>);
impl Read for SerialWire {
    fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
        self.0.read(b)
    }
}
impl Write for SerialWire {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.write(b)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}
impl Wire for SerialWire {
    fn set_wait(&mut self, d: Duration) -> std::io::Result<()> {
        self.0.set_timeout(d).map_err(std::io::Error::other)
    }
}

struct TcpWire(TcpStream);
impl Read for TcpWire {
    fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
        self.0.read(b)
    }
}
impl Write for TcpWire {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.write(b)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}
impl Wire for TcpWire {
    fn set_wait(&mut self, d: Duration) -> std::io::Result<()> {
        self.0.set_read_timeout(Some(d))
    }
}

/// Splits a byte stream into frames and debug-text lines.
#[derive(Default)]
pub struct Deframer {
    buf: Vec<u8>,
    text: Vec<u8>,
    /// Bytes checked for MeshCore frames, until the stream turns out to be Meshtastic.
    seen: Vec<u8>,
    meshtastic: bool,
    meshcore: bool,
    /// Lines left out of the log because they were data, not text.
    unreadable: usize,
}

pub enum Chunk {
    Frame(Vec<u8>),
    Text(String),
}

impl Deframer {
    /// Look for MeshCore frames in what came before any Meshtastic header.
    fn sniff(&mut self, bytes: &[u8]) {
        if self.meshtastic || self.meshcore {
            return;
        }
        self.seen.extend_from_slice(bytes);
        let header = self.seen.windows(2).position(|w| w == [START1, START2]);
        self.meshcore = has_meshcore_frame(&self.seen[..header.unwrap_or(self.seen.len())]);
        self.meshtastic = header.is_some() && !self.meshcore;
        if self.meshtastic || self.meshcore {
            self.seen = Vec::new();
        } else if self.seen.len() > 2048 {
            self.seen.drain(..self.seen.len() - 1024);
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<Chunk> {
        self.sniff(bytes);
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        loop {
            let Some(pos) = self.buf.iter().position(|&b| b == START1) else {
                self.take_text(self.buf.len(), &mut out);
                break;
            };
            self.take_text(pos, &mut out);
            if self.buf.len() < 4 {
                break;
            }
            if self.buf[1] != START2 {
                self.text.push(self.buf.remove(0));
                continue;
            }
            let len = ((self.buf[2] as usize) << 8) | self.buf[3] as usize;
            if len > MAX_FRAME {
                // Not a real header; treat the start byte as text and resync.
                self.text.push(self.buf.remove(0));
                continue;
            }
            if self.buf.len() < 4 + len {
                break;
            }
            out.push(Chunk::Frame(self.buf[4..4 + len].to_vec()));
            self.buf.drain(..4 + len);
        }
        out
    }

    fn take_text(&mut self, n: usize, out: &mut Vec<Chunk>) {
        self.text.extend(self.buf.drain(..n));
        while let Some(nl) = self.text.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.text.drain(..=nl).collect();
            let s = strip_ansi(&String::from_utf8_lossy(&line)).trim().to_string();
            if !readable(&s) {
                self.unreadable += 1;
            } else if !s.is_empty() {
                out.push(Chunk::Text(s));
            }
        }
        if self.text.len() > 4096 {
            self.text.clear();
        }
    }
}

/// Whether a line is text worth showing. A stray bad byte (a cut-off emoji in a
/// node name) is fine; a line that is mostly data isn't.
fn readable(s: &str) -> bool {
    let bad = s.chars().filter(|&c| c == '\u{fffd}' || (c.is_control() && c != '\t')).count();
    bad * 10 <= s.chars().count()
}

/// Whether these bytes hold a whole MeshCore companion frame: `>`, a two-byte
/// length (low byte first), then a payload that is either news the radio sends
/// on its own (codes 0x80 to 0x90) or its answer to the device question.
fn has_meshcore_frame(b: &[u8]) -> bool {
    (0..b.len().saturating_sub(3)).any(|i| {
        let len = b[i + 1] as usize | (b[i + 2] as usize) << 8;
        b[i] == b'>'
            && (1..=300).contains(&len)
            && b.len() >= i + 3 + len
            && match b[i + 3] {
                0x80..=0x90 => true,
                crate::meshcore::RESP_DEVICE_INFO => len >= 2,
                _ => false,
            }
    })
}

/// Remove terminal colour codes from the radio's debug text.
pub(crate) fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            if it.peek() == Some(&'[') {
                it.next();
                for d in it.by_ref() {
                    if d.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

pub fn frame(payload: &[u8]) -> Vec<u8> {
    let mut v = vec![START1, START2, (payload.len() >> 8) as u8, payload.len() as u8];
    v.extend_from_slice(payload);
    v
}

pub struct Link {
    wire: Box<dyn Wire>,
    de: Deframer,
    queue: std::collections::VecDeque<Chunk>,
    pub target: Target,
}

impl Link {
    /// Open and wake the radio so it starts talking the framed protocol.
    pub fn open(target: &Target) -> Result<Link> {
        let mut link = Link::open_passive(target)?;
        link.wake()?;
        Ok(link)
    }

    /// Wake a sleeping radio and resync its parser.
    pub fn wake(&mut self) -> Result<()> {
        self.wire.write_all(&[START2; 32])?;
        self.wire.flush()?;
        std::thread::sleep(Duration::from_millis(100));
        Ok(())
    }

    /// Listen for `wait` without sending anything. Text lines heard are returned;
    /// frames stay queued for the caller.
    pub fn listen(&mut self, wait: Duration) -> Result<Vec<String>> {
        let until = Instant::now() + wait;
        let mut text = Vec::new();
        let mut keep = Vec::new();
        while let Some(c) = self.next(until.saturating_duration_since(Instant::now()))? {
            match c {
                Chunk::Text(t) => text.push(t),
                f => keep.push(f),
            }
            if Instant::now() >= until {
                break;
            }
        }
        self.queue.extend(keep);
        Ok(text)
    }

    /// Open without sending a single byte (for identifying what's on a port).
    pub fn open_passive(target: &Target) -> Result<Link> {
        let wire = open_wire(target)?;
        Ok(Link { wire, de: Deframer::default(), queue: Default::default(), target: target.clone() })
    }

    /// True once the radio has sent a MeshCore frame (and no Meshtastic one before it).
    pub fn is_meshcore(&self) -> bool {
        self.de.meshcore
    }

    /// True once the radio has sent data that is neither text nor a Meshtastic frame.
    pub fn heard_data(&self) -> bool {
        self.de.unreadable > 0
    }

    /// Ask, in MeshCore's own framing, what the device is. Meshtastic radios
    /// skip bytes that don't start one of their frames.
    pub fn ask_meshcore(&mut self) -> Result<()> {
        self.wire.write_all(&[b'<', 2, 0, crate::meshcore::CMD_DEVICE_QUERY, crate::meshcore::APP_PROTOCOL])?;
        self.wire.flush()?;
        Ok(())
    }

    pub fn send(&mut self, payload: &[u8]) -> Result<()> {
        self.wire.write_all(&frame(payload))?;
        self.wire.flush()?;
        Ok(())
    }

    /// Next frame or text line, or None after `wait`.
    pub fn next(&mut self, wait: Duration) -> Result<Option<Chunk>> {
        let until = Instant::now() + wait;
        loop {
            if let Some(c) = self.queue.pop_front() {
                return Ok(Some(c));
            }
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            self.wire.set_wait(left.min(Duration::from_millis(200)))?;
            let mut b = [0u8; 1024];
            match self.wire.read(&mut b) {
                Ok(0) => bail!("The radio closed the connection"),
                Ok(n) => {
                    let chunks = self.de.push(&b[..n]);
                    self.queue.extend(chunks);
                }
                Err(e) if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) => {}
                Err(e) => return Err(e).context("Lost the connection to the radio"),
            }
        }
    }
}

/// What a port's own output says it is, before Forge sends it anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Heard {
    /// An ESP32 sitting in its ROM bootloader (update mode).
    EspBootloader,
    /// A device that names itself MeshCore.
    MeshCore,
}

/// Recognise a device from the text it prints on its own.
pub fn recognise(lines: &[String]) -> Option<Heard> {
    let all = lines.join("\n").to_ascii_lowercase();
    if all.contains("waiting for download") || (all.contains("esp-rom") && all.contains("download")) {
        return Some(Heard::EspBootloader);
    }
    if all.contains("meshcore") {
        return Some(Heard::MeshCore);
    }
    None
}

/// Open the raw byte connection (serial at 115200 with the ESP32 reset line
/// released, or TCP) without sending anything.
impl Wire for crate::ble::BleWire {
    fn set_wait(&mut self, d: Duration) -> std::io::Result<()> {
        crate::ble::BleWire::set_wait(self, d);
        Ok(())
    }
}

pub(crate) fn open_wire(target: &Target) -> Result<Box<dyn Wire>> {
    Ok(match target {
        Target::Ble { id, .. } => Box::new(crate::ble::BleWire::open(id)?),
        Target::Serial { port } => {
            let mut p = serialport::new(port, 115_200)
                .timeout(Duration::from_millis(100))
                .open()
                .with_context(|| format!("Couldn't open {port}. Is another app using it?"))?;
            // Keep ESP32 boards running. On boards with a USB-to-serial chip,
            // RTS drives EN (reset) and DTR drives GPIO 0 (the boot button)
            // through the auto-reset circuit, so both stay released: a held
            // GPIO 0 reads as a pressed button (MeshCore starts its rescue
            // command line). Boards with built-in USB need DTR on to talk.
            let _ = p.write_request_to_send(false);
            let _ = p.write_data_terminal_ready(!usb_serial_bridge(port));
            Box::new(SerialWire(p))
        }
        Target::Tcp { host, port } => {
            let addr = (host.as_str(), port.unwrap_or(4403))
                .to_socket_addrs()?
                .next()
                .with_context(|| format!("Couldn't find {host}"))?;
            let s = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
                .with_context(|| format!("Couldn't reach {}", target.label()))?;
            s.set_nodelay(true)?;
            Box::new(TcpWire(s))
        }
    })
}

/// USB-to-serial chips (Silicon Labs CP210x, WCH CH34x, FTDI) wired to an
/// ESP32 auto-reset circuit, as on Heltec, LilyGO and similar boards.
const BRIDGE_VIDS: &[u16] = &[0x10c4, 0x1a86, 0x0403];

fn usb_serial_bridge(port: &str) -> bool {
    serialport::available_ports().ok().into_iter().flatten().any(|p| {
        p.port_name == port && matches!(p.port_type, serialport::SerialPortType::UsbPort(ref u) if BRIDGE_VIDS.contains(&u.vid))
    })
}

#[derive(Debug, Serialize, Clone)]
pub struct PortInfo {
    pub port: String,
    pub label: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub likely_radio: bool,
}

/// USB vendor IDs of chips found on LoRa boards (Espressif, Silicon Labs CP210x,
/// WCH CH34x, FTDI, Nordic / Adafruit / RAK / Seeed nRF52 bootloaders, Raspberry Pi).
const RADIO_VIDS: &[u16] = &[0x303a, 0x10c4, 0x1a86, 0x0403, 0x239a, 0x1915, 0x2886, 0x2e8a];

/// Linux lists every built-in serial port (/dev/ttyS0..31 on a PC, the
/// Raspberry Pi's GPIO UART as ttyAMA0/ttyS0) whether or not anything is
/// attached. Radios plug in over USB, so these only clutter the list.
fn built_in_uart(name: &str) -> bool {
    ["/dev/ttyS", "/dev/ttyAMA", "/dev/ttyAML", "/dev/ttymxc", "/dev/ttySAC"]
        .iter()
        .any(|pre| name.strip_prefix(pre).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())))
}

pub fn list_ports() -> Vec<PortInfo> {
    let mut out: Vec<PortInfo> = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        // macOS lists each device twice; the cu.* node is the one to open.
        .filter(|p| !p.port_name.starts_with("/dev/tty."))
        .filter(|p| !p.port_name.contains("Bluetooth") && !p.port_name.contains("debug-console"))
        .filter(|p| matches!(p.port_type, serialport::SerialPortType::UsbPort(_)) || !built_in_uart(&p.port_name))
        .map(|p| match p.port_type {
            serialport::SerialPortType::UsbPort(u) => {
                let name = u.product.clone().or(u.manufacturer.clone()).unwrap_or_else(|| "USB serial".into());
                PortInfo {
                    label: name,
                    vid: Some(u.vid),
                    pid: Some(u.pid),
                    likely_radio: RADIO_VIDS.contains(&u.vid),
                    port: p.port_name,
                }
            }
            _ => PortInfo { label: "Serial port".into(), vid: None, pid: None, likely_radio: false, port: p.port_name },
        })
        .collect();
    out.sort_by(|a, b| b.likely_radio.cmp(&a.likely_radio).then(a.port.cmp(&b.port)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_built_in_linux_uarts() {
        for n in ["/dev/ttyS0", "/dev/ttyS31", "/dev/ttyAMA0", "/dev/ttyAMA10"] {
            assert!(built_in_uart(n), "{n}");
        }
        for n in ["/dev/ttyUSB0", "/dev/ttyACM0", "/dev/cu.usbmodem1101", "COM3", "/dev/ttyS", "/dev/ttySerial"] {
            assert!(!built_in_uart(n), "{n}");
        }
    }

    #[test]
    fn deframer_splits_frames_and_text() {
        let mut d = Deframer::default();
        let mut bytes = b"INFO boot ok\n".to_vec();
        bytes.extend(frame(&[1, 2, 3]));
        bytes.extend(b"DEBUG x\n");
        bytes.extend(frame(&[9; 300]));
        // Feed in awkward pieces to exercise buffering.
        let mut got = Vec::new();
        for piece in bytes.chunks(7) {
            got.extend(d.push(piece));
        }
        let frames: Vec<_> = got.iter().filter_map(|c| if let Chunk::Frame(f) = c { Some(f.len()) } else { None }).collect();
        let text: Vec<_> = got.iter().filter_map(|c| if let Chunk::Text(t) = c { Some(t.clone()) } else { None }).collect();
        assert_eq!(frames, vec![3, 300]);
        assert_eq!(text, vec!["INFO boot ok", "DEBUG x"]);
        let mut d = Deframer::default();
        let got = d.push(b"\x1b[34mDEBUG \x1b[0m| hello\n");
        assert!(matches!(&got[0], Chunk::Text(t) if t == "DEBUG | hello"));
    }

    #[test]
    fn meshcore_frames_are_recognised_and_kept_out_of_the_log() {
        let mc = |payload: &[u8]| [&[b'>', payload.len() as u8, 0][..], payload].concat();
        // News of a packet heard on the air, with a newline byte inside, in awkward pieces.
        let mut news = vec![0x88, 0x2f, 0xa1];
        news.extend([0xfe, 0x00, 0x91, 0xc4, 0x0a, 0x81, 0x05, 0xd0]);
        let mut d = Deframer::default();
        let mut got = Vec::new();
        for piece in mc(&news).chunks(2) {
            got.extend(d.push(piece));
        }
        assert!(d.meshcore);
        assert!(got.is_empty());
        assert_eq!(d.unreadable, 1);
        // The answer to the device question.
        let mut d = Deframer::default();
        d.push(&mc(&[13, 14, 0, 40]));
        assert!(d.meshcore);
    }

    #[test]
    fn meshtastic_radios_are_not_taken_for_meshcore() {
        let mut d = Deframer::default();
        d.push(b"INFO  | 12:00:01 [Router] a -> b, len=5 > 3\nDEBUG > x\n");
        assert!(!d.meshcore);
        // Bytes that look like a MeshCore frame, inside a Meshtastic one.
        d.push(&frame(&[9, b'>', 2, 0, 0x88, 1, 1]));
        assert!(!d.meshcore && d.meshtastic);
        d.push(&[b'>', 2, 0, 0x88, 1]);
        assert!(!d.meshcore);
    }

    #[test]
    fn a_stray_bad_byte_does_not_hide_a_log_line() {
        let mut d = Deframer::default();
        let got = d.push(b"INFO  | 12:00:01 Node name is Ridge \xf0\x9f, 3 hops away\n");
        assert!(matches!(&got[0], Chunk::Text(t) if t.contains("3 hops away")));
    }

    #[test]
    fn deframer_resyncs_after_a_false_start() {
        let mut d = Deframer::default();
        let mut bytes = vec![START1, 0x00];
        bytes.extend(frame(&[7]));
        let got = d.push(&bytes);
        assert!(got.iter().any(|c| matches!(c, Chunk::Frame(f) if f == &vec![7])));
    }

    #[test]
    fn recognises_devices_from_their_own_text() {
        let l = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(recognise(&l(&["ESP-ROM:esp32s3-20210327", "boot:0x0 (DOWNLOAD(USB/UART0))", "waiting for download"])), Some(Heard::EspBootloader));
        assert_eq!(recognise(&l(&["MeshCore companion v1.18.0"])), Some(Heard::MeshCore));
        assert_eq!(recognise(&l(&["INFO  | 12:00:01 Booting Meshtastic"])), None);
        assert_eq!(recognise(&[]), None);
    }
}
