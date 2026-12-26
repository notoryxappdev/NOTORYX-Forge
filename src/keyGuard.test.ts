import { describe, expect, it } from "vitest";
import { keysReplaced, openLink } from "./keyGuard";
import { restoreDraft } from "./clone";
import { draftOf, planFor } from "./model";
import type { McState } from "./mc";
import type { RadioState, Target } from "./types";

const radio = (priv: string, pub: string): RadioState => ({
  node_num: 1, node_id: "!1", read_at: "", my_info: {}, metadata: {}, owner: { long_name: "A" }, module_config: {}, channels: [],
  config: { security: { private_key: priv, public_key: pub, serial_enabled: true }, lora: { hop_limit: 3 } },
});
const edit = (st: RadioState, area: string, k: string, v: string | number | boolean) => { const d = draftOf(st); d.config[area][k] = v; return planFor(st, d); };

describe("key-loss guard", () => {
  const st = radio("old", "pub-old");
  it("stays quiet when the keys stay", () => {
    expect(keysReplaced(st, edit(st, "lora", "hop_limit", 5))).toBeNull();
    expect(keysReplaced(st, edit(st, "security", "serial_enabled", false))).toBeNull();
  });
  it("speaks up when a write replaces or clears the key", () => {
    expect(keysReplaced(st, edit(st, "security", "private_key", "new"))).toMatch(/replaces/);
    expect(keysReplaced(st, edit(st, "security", "private_key", ""))).toMatch(/clears/);
  });
  it("covers a snapshot from before the key changed", () => {
    expect(keysReplaced(st, planFor(st, restoreDraft(radio("older", "pub-older"), st)))).toMatch(/replaces/);
  });
  it("covers a radio that doesn't show its private key", () => {
    const hidden = radio("", "pub-old");
    expect(keysReplaced(hidden, edit(hidden, "security", "serial_enabled", false))).toMatch(/can't see/);
    expect(keysReplaced(hidden, edit(hidden, "lora", "hop_limit", 5))).toBeNull();
  });
});

describe("whether others could read a key on its way", () => {
  const tcp: Target = { kind: "tcp", host: "10.0.0.5" }, usb: Target = { kind: "serial", port: "x" }, ble: Target = { kind: "ble", id: "x", name: "x" };
  const mt = (target: Target, mode = "RANDOM_PIN", priv = "old"): RadioState => { const st = radio(priv, "pub"); return { ...st, target, config: { ...st.config, bluetooth: { mode } } }; };
  const mc = (target: Target) => ({ target, settings: {} }) as unknown as McState;
  it("warns on Wi-Fi for both systems", () => {
    expect(openLink(mc(tcp))).toMatch(/network unencrypted.*Use USB, or a network you trust/);
    expect(openLink(mc(tcp))).not.toMatch(/already sent/);
    expect(openLink(mt(tcp))).toMatch(/network unencrypted.*already sent them once/);
    expect(openLink(mt(tcp, "FIXED_PIN", ""))).not.toMatch(/already sent/);
  });
  it("stays quiet on USB and on paired Bluetooth", () => {
    for (const st of [mt(usb), mt(usb, "NO_PIN"), mc(usb), mt(ble), mt(ble, "FIXED_PIN"), mc(ble)]) expect(openLink(st)).toBeNull();
  });
  it("warns on Bluetooth only when the radio pairs with no PIN", () => {
    expect(openLink(mt(ble, "NO_PIN"))).toMatch(/no PIN.*unencrypted/);
  });
});
