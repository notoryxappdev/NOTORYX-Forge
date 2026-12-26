import { describe, expect, it } from "vitest";
import { keysReplaced } from "./keyGuard";
import { restoreDraft } from "./clone";
import { draftOf, planFor } from "./model";
import type { RadioState } from "./types";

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
