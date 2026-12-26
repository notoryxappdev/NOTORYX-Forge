// Before anything erases or replaces a radio's keys, say what breaks.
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
