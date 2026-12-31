// Frequency hopping (FHSS) plans for MeshCore radios whose firmware was built
// with hopping support. The radio does the hopping; Forge reads and writes the
// plan as one setting, "fhss": "off", a plan, or a plan and a mode.

export type FhssMode = "auto" | "follow" | "leader";

/** One hopping plan. Every radio on the mesh needs the same one. */
export interface FhssPlan {
  /** Hopping channels, 2 to 128. */
  count: number;
  /** Picks the order the channels are visited in. 1 is the shared default. */
  orderSeed: number;
  /** Moves each channel inside its share of the band. 0 is even spacing. */
  spacingSeed: number;
  /** Band edges in kHz. */
  lowKhz: number;
  highKhz: number;
  /** LoRa bandwidth in Hz. */
  bwHz: number;
  sf: number;
  /** Coding rate denominator: 5 means 4/5. */
  cr: number;
}

export interface Fhss { on: boolean; plan: FhssPlan; mode: FhssMode }

/** 50 channels across 902-928 MHz: 520 kHz apart, 20 s cycle. */
export const FHSS_US50: FhssPlan = { count: 50, orderSeed: 1, spacingSeed: 0, lowKhz: 902000, highKhz: 928000, bwHz: 125000, sf: 7, cr: 5 };
/** What `set fhss default` selects: 64 channels, 25.6 s cycle. */
export const FHSS_DEFAULT: FhssPlan = { ...FHSS_US50, count: 64 };
export const FHSS_PRESETS: { title: string; plan: FhssPlan }[] = [
  { title: "50 channels, 902–928 MHz", plan: FHSS_US50 },
  { title: "64 channels, 902–928 MHz", plan: FHSS_DEFAULT },
];
export const FHSS_MODES: [FhssMode, string, string][] = [
  ["auto", "Automatic", "Listens first, then starts a schedule if no other radio has one."],
  ["follow", "Follow only", "Waits until it hears a schedule and never starts one."],
  ["leader", "Leader", "Starts a schedule straight away and keeps its own timing. Use one per mesh."],
];

const SLOT_MS = 400;
const MAX_FRAME = 255;
const MAX_SEED = 0xffffffff;

/** "902.5" -> 902500: up to three decimals, times 1000. NaN when it isn't a number. */
export function thousandths(s: string): number {
  const m = /^(\d{1,10})(?:\.(\d{1,3}))?$/.exec(s.trim());
  return m ? Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0")) : NaN;
}
const milli = (v: number) => `${Math.floor(v / 1000)}.${String(v % 1000).padStart(3, "0")}`;
/** 902000 -> "902", 62500 -> "62.5": for an input box. */
export const trimThousandths = (v: number) => (Number.isFinite(v) ? String(v / 1000) : "");

const whole = (s: string) => (/^\d{1,10}$/.test(s.trim()) ? Number(s) : NaN);
const seed = (s: string, fallback: number) => (s.trim() === "" || s.trim() === "default" ? fallback : whole(s));

/** The plan as the firmware prints it, such as "50,1,902.000,928.000,125.000,7,5". A zero spacing seed is left out. */
export function planText(p: FhssPlan): string {
  return [p.count, p.orderSeed, ...(p.spacingSeed ? [p.spacingSeed] : []), milli(p.lowKhz), milli(p.highKhz), milli(p.bwHz), p.sf, p.cr].join(",");
}

/** Reads `count,low,high,bw,sf,cr` with one or two seeds after the count. Undefined when the text isn't a plan. */
export function parsePlan(text: string): FhssPlan | undefined {
  const f = text.trim().split(",");
  if (f.length < 6 || f.length > 8) return undefined;
  const s = f.length - 6;
  const p: FhssPlan = {
    count: whole(f[0]),
    orderSeed: s >= 1 ? seed(f[1], 1) : 1,
    spacingSeed: s === 2 ? seed(f[2], 0) : 0,
    lowKhz: thousandths(f[s + 1]),
    highKhz: thousandths(f[s + 2]),
    bwHz: thousandths(f[s + 3]),
    sf: whole(f[s + 4]),
    cr: whole(f[s + 5]),
  };
  return Object.values(p).every(Number.isFinite) ? p : undefined;
}

/** The "fhss" setting as Forge keeps it: "off", a plan, or a plan and "follow" or "leader". */
export function parseFhss(value: string | undefined): Fhss | undefined {
  const v = (value ?? "").trim();
  if (v.toLowerCase() === "off") return { on: false, plan: FHSS_US50, mode: "auto" };
  const [planPart, mode = "auto", ...rest] = v.split(/\s+/);
  const plan = parsePlan(planPart);
  if (!plan || rest.length || !["auto", "follow", "leader"].includes(mode)) return undefined;
  return { on: true, plan, mode: mode as FhssMode };
}

export function fhssText(f: Fhss): string {
  return !f.on ? "off" : f.mode === "auto" ? planText(f.plan) : `${planText(f.plan)} ${f.mode}`;
}

/** A new random hopping key: 32 hex digits. */
export const newHopKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
export const hopKeyOk = (k: string) => /^[0-9a-f]{32}$/i.test(k.trim());

/** Width of each channel's share of the band in Hz; with even spacing, the distance between channels. */
export const spacingHz = (p: FhssPlan) => Math.floor(((p.highKhz - p.lowKhz) * 1000) / p.count);
/** Seconds to visit every channel once. */
export const cycleSeconds = (p: FhssPlan) => (SLOT_MS * p.count) / 1000;
/** Largest whole-kHz shift a spacing seed can apply; zero means there's no room for one. */
export function maxOffsetKhz(p: FhssPlan): number {
  const width = spacingHz(p);
  return width > p.bwHz + 1000 ? Math.floor((width - p.bwHz - 1000) / 2000) : 0;
}

/** Preamble the firmware sends, in symbols. */
const preambleSymbols = (sf: number) => (sf <= 8 ? 32 : 16);

/** Time on air of a frame with the plan's settings, in ms, worked out the way the firmware does it. SF5 and SF6 have a longer sync. */
export function frameAirtimeMs(p: FhssPlan, bytes: number): number {
  const symbolUs = Math.floor((2 ** p.sf * 1e6) / p.bwHz);
  const lowRate = 2 ** p.sf * 1000 >= 16 * p.bwHz ? 1 : 0;
  const short = p.sf <= 6;
  const bits = Math.max(8 * bytes + 16 + 20 - 4 * p.sf + (short ? 0 : 8), 0);
  const payload = 8 + Math.ceil(bits / (4 * (p.sf - 2 * lowRate))) * p.cr;
  return Math.floor((preambleSymbols(p.sf) + (short ? 6.25 : 4.25) + payload) * symbolUs) / 1000;
}

/** The longest frame that takes under 400 ms on air: 255 when every frame fits, 0 when none does. */
export function maxBytesInSlot(p: FhssPlan): number {
  for (let b = MAX_FRAME; b > 0; b--) if (frameAirtimeMs(p, b) < SLOT_MS) return b;
  return 0;
}

/** Hopping channels the US rule asks for at this bandwidth: 50 below 250 kHz, 25 from 250 kHz up. */
export const minimumUsChannels = (p: FhssPlan) => (p.bwHz < 250000 ? 50 : 25);

/** Least distance between two neighbouring channels that any spacing seed could give, in Hz. */
const minSpacingHz = (p: FhssPlan) => spacingHz(p) - (p.spacingSeed ? 2000 * maxOffsetKhz(p) : 0);

/** About how wide the signal is at 20 dB down, in Hz: the width the US rule goes by. An estimate for SF7; SF5 and SF6 are wider. */
const realWidthHz = (p: FhssPlan) => p.bwHz * 1.22;

/** The first reason the firmware would refuse the plan. Mirrors the firmware's own parser. */
export function planProblem(p: FhssPlan): string | undefined {
  const int = Number.isInteger;
  if (!int(p.count) || p.count < 2 || p.count > 128) return "Frequency hopping needs 2 to 128 channels.";
  if (![p.orderSeed, p.spacingSeed].every((s) => int(s) && s >= 0 && s <= MAX_SEED)) return "Hopping seeds go from 0 to 4294967295.";
  if (!(p.lowKhz >= 137000 && p.highKhz <= 2500000 && p.highKhz > p.lowKhz)) return "The hopping range must sit between 137 and 2500 MHz, lowest frequency first.";
  if (!(p.bwHz > 0)) return "The hopping bandwidth must be above zero.";
  if (p.bwHz * p.count > (p.highKhz - p.lowKhz) * 1000) return "That many hopping channels of this bandwidth don't fit in the range.";
  if (!int(p.sf) || p.sf < 5 || p.sf > 12) return "The hopping spreading factor must be 5 to 12.";
  if (!int(p.cr) || p.cr < 4 || p.cr > 8) return "The hopping coding rate must be 4/5 to 4/8.";
  if (p.spacingSeed !== 0 && maxOffsetKhz(p) === 0) return "There's no room to move the hopping channels. Set the spacing seed to 0.";
  return undefined;
}

/**
 * Ways the plan falls outside the US 902-928 MHz hopping rules (FCC 15.247).
 * Advisory only: Forge can't judge compliance, and the radio only checks these with `fhss.rules` set to fcc.
 */
export function planAdvisories(p: FhssPlan): string[] {
  const out: string[] = [];
  if (p.lowKhz < 902000 || p.highKhz > 928000) out.push("Part of this range is outside 902–928 MHz.");
  if (realWidthHz(p) > 500000) out.push("At this bandwidth the signal is really wider than 500 kHz, which isn't allowed.");
  else if (p.count < minimumUsChannels(p)) out.push(`The US rule asks for at least ${minimumUsChannels(p)} hopping channels at this bandwidth.`);
  if (minSpacingHz(p) < 25000) out.push("Hopping channels must be at least 25 kHz apart.");
  else if (p.spacingSeed === 0 && spacingHz(p) < realWidthHz(p)) out.push("These channels are closer together than the signal's real width.");
  const fit = maxBytesInSlot(p);
  if (fit === 0) out.push("Every packet stays on one channel longer than 0.4 s.");
  else if (fit < MAX_FRAME) out.push(`Packets over ${fit} bytes stay on one channel longer than 0.4 s.`);
  if (p.spacingSeed !== 0) out.push("A spacing seed can put channels closer together than their real width.");
  return out;
}
