// Commands typed by hand: what to warn about first, and which ones to remember.
// Forge can't know what a custom firmware's own commands do, so the warnings
// only cover the ones it recognizes.
import { bytes } from "./model";

export interface McReply { status: "reply" | "silent" | "refused" | "disconnected"; text: string }
export interface Said { n: number; at: string; command: string; reply?: McReply; error?: string }

/** The longest command every kind of link carries (the same limit as the Rust side). */
export const MAX_COMMAND = 159;
export const MAX_SAVED = 30;
/** How many commands and replies stay on screen. */
export const MAX_SAID = 200;

export interface Where { remote: boolean; network: boolean }

export function commandProblem(text: string): string | undefined {
  const c = text.trim();
  if (/[\u0000-\u001f\u007f]/.test(c)) return "Send one command at a time, with no line breaks.";
  const n = bytes(c);
  if (n > MAX_COMMAND) return `That's ${n} bytes. The radio takes up to ${MAX_COMMAND}.`;
}

/** Only asks for information, as far as Forge can tell. */
export const onlyReads = (text: string) => /^(get|ver|board|help|clock|neighbors|stats[\w-]*)(\s|$)/i.test(text.trim()) && !/^clock\s+\S/i.test(text.trim());

/** The radio didn't run it, so nothing on it changed. */
export const notRun = (r: McReply) => r.status === "refused" || /^(error:?\s*)?unknown (command|config|setting)\b/i.test(r.text.trim());

/** Carries a password or a key, so it's never saved. */
export const carriesSecret = (text: string) => !/^get\s/i.test(text.trim()) && /passw|passphrase|secret|prv|psk|\bpwd\b|key|\bpin\b/i.test(text);

/** What to say before sending a command that could do harm. Empty when it can go straight out. */
export function commandWarnings(text: string, w: Where): string[] {
  const c = text.trim().toLowerCase();
  const out: string[] = [];
  const setting = /^set\s+(\S+)/.exec(c)?.[1] ?? "";
  if (/\b(erase|wipe|format|factory\w*)\b/.test(c)) out.push("This may wipe the radio's settings, channels and identity. There's no undo, so make a backup first.");
  if (/^(reboot|restart|reset|clkreboot)\b/.test(c)) out.push(w.remote ? "The radio restarts. If it doesn't come back, someone has to go to it." : "The radio restarts, and Forge loses the connection until you read it again.");
  if (/^(poweroff|power off|shutdown|halt|sleep)\b/.test(c)) out.push(w.remote ? "The radio turns off, and someone has to go to it to turn it back on." : "The radio turns off. You may have to press its button to turn it back on.");
  if (/\b(ota|dfu|bootloader)\b/.test(c)) out.push("The radio goes into update mode and may stop working as a radio until it restarts.");
  if (/prv\.key/.test(c)) {
    out.push(setting === "prv.key" ? "This replaces the radio's identity. Without a backup of the old key, it can't be undone." : "This shows the radio's private key on screen. Anyone who has it can pretend to be this radio.");
    if (w.network) out.push("This radio is on Wi-Fi or the network, so its private key would travel unencrypted.");
  }
  if (/^password\b/.test(c)) out.push("This changes the admin password. The radio can't tell you what it is later, so keep it somewhere safe.");
  if (w.remote && (/^tempradio\b/.test(c) || /^(radio|freq|bw|sf|cr|tx|repeat|fhss.*|path\.hash\.mode)$/.test(setting))) out.push("Over the mesh, this can put the radio out of reach. Someone would then have to go to it.");
  return out;
}

const KEY = "forge.mcCommands";
export const cleanSaved = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && !!x.trim() && !commandProblem(x) && !carriesSecret(x)).map((x) => x.trim()))].slice(0, MAX_SAVED) : [];
export function savedCommands(): string[] {
  try { return cleanSaved(JSON.parse(localStorage.getItem(KEY) ?? "[]")); } catch { return []; }
}
export function saveCommands(list: string[]): string[] {
  const l = cleanSaved(list);
  try { localStorage.setItem(KEY, JSON.stringify(l)); } catch { /* private window */ }
  return l;
}

export function replyNote(r: McReply): string {
  switch (r.status) {
    case "silent": return "No answer. Some commands don't send one, so it may still have worked.";
    case "refused": return "The radio's firmware refused this command. It may not know it.";
    case "disconnected": return "The connection closed. If the radio is restarting, wait a moment, then choose Read again.";
    default: return "";
  }
}
