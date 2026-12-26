// Before anything erases or replaces a radio's keys, say what breaks.
import type { McState } from "./mc";
import type { Plan, RadioState } from "./types";

export const KEY_LOSS = "Direct messages to this radio will stop working for everyone who has its old key, until each of them gets the new one.";

/**
 * Why writing `plan` gives the radio a different identity, or null when its keys
 * stay. `plan` holds only the sections being written.
 */
export function keysReplaced(read: RadioState, plan: Plan): string | null {
  const next = plan.config.security;
  if (!next) return null;
  const was = read.config.security ?? {};
  if ((next.private_key ?? "") !== (was.private_key ?? "")) return next.private_key ? "This change replaces the radio's private key." : "This change clears the radio's private key, and the radio makes a new one.";
  // A radio that keeps its private key to itself reports a blank. Writing the
  // section sends that blank back, and the radio answers by making a new key.
  if (!was.private_key && was.public_key) return "Forge can't see this radio's private key, so writing its Security settings can make the radio create a new one.";
  if ((next.public_key ?? "") !== (was.public_key ?? "")) return "This change replaces the radio's public key.";
  return null;
}

/** What the user has to accept before a private key crosses a link others could listen to. */
export interface KeyLink { risk: string | null; agreed: boolean }
/** USB, or another link nobody else can read. */
export const SAFE_LINK: KeyLink = { risk: null, agreed: false };

/**
 * Why a radio's keys could be read by others on the way to or from it, or null
 * when they can't. TCP has no encryption on either firmware. Bluetooth is
 * encrypted once paired, and both firmwares insist on pairing, except
 * Meshtastic set to pair with no PIN.
 */
export function openLink(st: RadioState | McState): string | null {
  const mt = "config" in st ? st : null;
  if (st.target?.kind === "tcp") {
    return "The radio's private key crosses the network unencrypted. Anyone on the same network could copy it and read or fake this radio's direct messages. Use USB, or a network you trust."
      + (mt?.config.security?.private_key ? " A Meshtastic radio sends its keys every time Forge reads it, so opening it over the network already sent them once." : "");
  }
  if (mt && st.target?.kind === "ble" && mt.config.bluetooth?.mode === "NO_PIN") {
    return "This radio's Bluetooth is set to pair with no PIN, so its private key crosses the air unencrypted. Anyone nearby could copy it and read or fake this radio's direct messages. Use USB, or set a Bluetooth PIN first.";
  }
  return null;
}
