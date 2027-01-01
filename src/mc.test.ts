import { describe, expect, it } from "vitest";
import { EMPTY_KEY, PRESETS, PUBLIC_KEY, checkMc, checkMcKit, draftOfMc, kitCantHop, kitWriteOrder, mcChanges, mcKitDraft, newMcKit, parseMcKit, planForMc, sameValue, splitRadio, unsavedNote, type McState } from "./mc";

const companion = (): McState => ({
  kind: "companion", read_at: "", node_id: "d00dfeed", public_key: "d00dfeedaa", firmware: "v1.18.0", build_date: "", board: "Heltec V3", protocol: 14,
  settings: { name: "D00DFEED", radio: "869.6179809,62.5,8,5", tx: "22", af: "1.0", "path.hash.mode": "0" },
  channels: [{ index: 0, name: "Public", secret: PUBLIC_KEY }, ...[1, 2, 3].map((i) => ({ index: i, name: "", secret: EMPTY_KEY }))],
  max_channels: 4, lat: 0, lon: 0, ble_pin: 0, max_tx: 22,
});

describe("MeshCore", () => {
  it("names the settings a radio couldn't save", () => {
    expect(unsavedNote({})).toBe("");
    expect(unsavedNote({ unsaved: [] })).toBe("");
    expect(unsavedNote({ unsaved: ["fhss"] })).toMatch(/couldn't save it.*restart.*Frequency hopping/);
  });

  it("won't send radio or path hash changes to a radio reached over the mesh", () => {
    const st: McState = { ...companion(), kind: "repeater", channels: [], via: "d00dfeed" };
    const d = draftOfMc(st);
    d.settings.name = "Hill Two";
    expect(checkMc(st, d)).toEqual([]);
    d.settings.radio = "910.525,62.5,7,5";
    d.settings["path.hash.mode"] = "1";
    expect(checkMc(st, d).filter((m) => m.includes("in person"))).toHaveLength(2);
    expect(checkMc({ ...st, via: null }, d).some((m) => m.includes("in person"))).toBe(false);
  });

  it("compares radio values the way the radio prints them", () => {
    expect(sameValue("910.5250244,62.5,7,5", "910.525,62.5,7,5")).toBe(true);
    expect(sameValue("910.525,62.5,7,5", "910.525,62.5,8,5")).toBe(false);
    expect(splitRadio("869.6179809,62.5,8,5")).toEqual({ freq: "869.618", bw: "62.5", sf: "8", cr: "5" });
  });

  it("plans only what changed and masks keys", () => {
    const st = companion();
    const d = draftOfMc(st);
    expect(planForMc(st, d)).toEqual({ settings: {}, channels: [] });
    d.settings.name = "Base";
    d.settings.radio = "869.618,62.5,8,5"; // same radio, written differently
    d.channels[1] = { index: 1, name: "Team", secret: btoa("k".repeat(16)) };
    const p = planForMc(st, d);
    expect(p.settings).toEqual({ name: "Base" });
    expect(p.channels.map((c) => c.index)).toEqual([1]);
    const ch = mcChanges(st, d);
    expect(ch.find((c) => c.path === "channel 1 key")?.to).toBe("•••");
    expect(ch.map((c) => c.path)).toContain("Name");
    expect(JSON.stringify(ch)).not.toContain(btoa("k".repeat(16)));
  });

  it("catches bad values before writing", () => {
    const st = companion();
    const d = draftOfMc(st);
    d.settings.tx = "30";
    d.settings.radio = "915,62.5,13,5";
    d.channels[1] = { index: 1, name: "Team", secret: btoa("k".repeat(32)) };
    d.ble_pin = 1234;
    const p = checkMc(st, d);
    expect(p.some((x) => x.includes("at most 22 dBm"))).toBe(true);
    expect(p.some((x) => x.includes("Spreading factor"))).toBe(true);
    expect(p.some((x) => x.includes("128-bit"))).toBe(true);
    expect(p.some((x) => x.includes("PIN"))).toBe(true);
    expect(checkMc(st, draftOfMc(st))).toEqual([]);
  });

  it("plans and checks frequency hopping as one setting", () => {
    const plan50 = "50,1,902.000,928.000,125.000,7,5";
    const st: McState = { ...companion(), settings: { ...companion().settings, fhss: "off" } };
    const d = draftOfMc(st);
    expect(checkMc(st, d)).toEqual([]);
    d.settings.fhss = `${plan50} leader`;
    expect(planForMc(st, d).settings).toEqual({ fhss: `${plan50} leader` });
    expect(mcChanges(st, d)).toEqual([{ path: "Frequency hopping", from: "off", to: `${plan50} leader` }]);
    expect(checkMc(st, d)).toEqual([]);
    // A plan the firmware would refuse stops the write.
    d.settings.fhss = "200,1,902.000,928.000,125.000,7,5";
    expect(checkMc(st, d)).toEqual(["Frequency hopping needs 2 to 128 channels."]);
    d.settings.fhss = "on";
    expect(checkMc(st, d)).toEqual(["Frequency hopping must be off, or a complete plan."]);
    // Not over the mesh: the radio would hop away before Forge could check it.
    d.settings.fhss = plan50;
    expect(checkMc({ ...st, via: "d00dfeed" }, d).some((m) => m.includes("frequency hopping in person"))).toBe(true);

    // The radio refuses new radio settings while it is hopping.
    const hopping: McState = { ...st, settings: { ...st.settings, fhss: plan50 } };
    const e = draftOfMc(hopping);
    e.settings.radio = "910.525,62.5,7,5";
    expect(checkMc(hopping, e).some((m) => m.includes("Turn frequency hopping off"))).toBe(true);
    e.settings.fhss = "off";
    expect(checkMc(hopping, e)).toEqual([]);
    // A radio without hopping firmware has no such setting and no checks.
    expect("fhss" in draftOfMc(companion()).settings).toBe(false);
  });

  it("builds team kits: names, shared channels, Public kept, old slots cleared", () => {
    const st = companion();
    st.channels[2] = { index: 2, name: "Old", secret: btoa("o".repeat(16)) };
    const k = { ...newMcKit(), radio: PRESETS[0].radio };
    const a = mcKitDraft(st, k, 1);
    const b = mcKitDraft(companion(), k, 2);
    expect(a.settings.name).toBe("Tech1");
    expect(b.settings.name).toBe("Tech2");
    expect(a.settings.radio).toBe("910.525,62.5,7,5");
    expect(a.channels[0]).toEqual({ index: 0, name: "Public", secret: PUBLIC_KEY });
    expect(a.channels[1]).toEqual(b.channels[1]);
    expect(a.channels[1].name).toBe("Team");
    expect(a.channels[2]).toEqual({ index: 2, name: "", secret: EMPTY_KEY });
    expect(checkMcKit(k, [1, 2])).toEqual([]);
    expect(checkMcKit(k, [1, 1]).length).toBe(1);
  });

  it("puts a hopping plan in a kit, repeaters first, and names radios that can't hop", () => {
    const plan50 = "50,1,902.000,928.000,125.000,7,5";
    const can = (kind: McState["kind"], name: string): McState => ({ ...companion(), kind, settings: { ...companion().settings, name, fhss: "off" } });
    const old = companion();
    const k = { ...newMcKit(), fhss: plan50 };
    expect(mcKitDraft(can("companion", "A"), k, 1).settings.fhss).toBe(plan50);
    // Firmware without hopping has no such setting, so the kit leaves it out.
    expect("fhss" in mcKitDraft(old, k, 2).settings).toBe(false);
    expect(kitCantHop(k, [can("companion", "A"), old])).toEqual([old]);
    expect(kitCantHop({ ...k, fhss: "off" }, [old])).toEqual([]);
    expect(kitCantHop(newMcKit(), [old])).toEqual([]);

    const radios = [can("companion", "Tech1"), can("repeater", "Ridge"), can("companion", "Tech2"), can("room_server", "Hut")].map((read) => ({ read }));
    expect(kitWriteOrder(k, radios).map((r) => r.read.settings.name)).toEqual(["Ridge", "Hut", "Tech1", "Tech2"]);
    // Turning hopping off, or leaving it alone, keeps the order the radios are in.
    expect(kitWriteOrder({ ...k, fhss: "off" }, radios)).toEqual(radios);
    expect(kitWriteOrder(newMcKit(), radios)).toEqual(radios);

    expect(checkMcKit(k, [1, 2])).toEqual([]);
    expect(checkMcKit({ ...k, fhss: "off" }, [1])).toEqual([]);
    expect(checkMcKit({ ...k, fhss: "on" }, [1])).toEqual(["The kit's frequency hopping plan isn't valid."]);
    expect(checkMcKit({ ...k, fhss: "200,1,902.000,928.000,125.000,7,5" }, [1])).toEqual(["Frequency hopping needs 2 to 128 channels."]);
    expect(parseMcKit(JSON.stringify(k)).fhss).toBe(plan50);
    expect(parseMcKit(JSON.stringify({ ...k, fhss: undefined })).fhss).toBeNull();
  });

  it("round-trips kit files and refuses others", () => {
    const k = newMcKit();
    expect(parseMcKit(JSON.stringify(k))).toEqual(k);
    expect(() => parseMcKit('{"kind":"notoryx-forge-kit","version":1}')).toThrow(/MeshCore kit/);
  });
});
