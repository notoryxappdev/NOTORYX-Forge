import { describe, expect, it } from "vitest";
import { buildFleet, csvCell, fleetCsv, hoppingRollout, updateDue, type Details } from "./fleet";
import type { SnapshotEntry } from "./types";

const e = (node_id: string, read_at: string, name = "", system?: "meshtastic" | "meshcore"): SnapshotEntry =>
  ({ file: `${node_id}-${read_at}.json`, node_id, read_at, name, label: "read", system });

describe("buildFleet", () => {
  it("makes one row per radio with its newest read, oldest read and count", () => {
    const rows = buildFleet([
      e("!aaaa0001", "2026-11-01T10:00:00Z", "Base"),
      e("aaaa0001", "2026-12-01T10:00:00Z", "Base renamed"),
      e("!AAAA0001", "2026-10-01T10:00:00Z", ""),
      e("!bbbb0002", "2026-11-15T10:00:00Z", "Truck"),
      e("deadbeef", "2026-11-20T10:00:00Z", "Hill", "meshcore"),
    ]);
    expect(rows.map((r) => r.name)).toEqual(["Base renamed", "Hill", "Truck"]);
    expect(rows[0]).toMatchObject({ reads: 3, firstSeen: "2026-10-01T10:00:00Z", system: "meshtastic" });
    expect(rows[1].system).toBe("meshcore");
  });
  it("keeps a Meshtastic and a MeshCore radio with the same id apart", () => {
    expect(buildFleet([e("abcd", "2026-01-01"), e("abcd", "2026-01-02", "", "meshcore")])).toHaveLength(2);
  });
});

describe("updateDue", () => {
  it("compares the radio with the pack", () => {
    expect(updateDue("2.7.24.1a2b3c4", "2.7.26.54e0d8d")).toBe(true);
    expect(updateDue("2.7.26.54e0d8d", "2.7.26.54e0d8d")).toBe(false);
    expect(updateDue("v1.18.0", "1.19.0")).toBe(true);
    expect(updateDue("v1.19.0-mybuild", "1.20.0")).toBe(false);
    expect(updateDue("v1.19.0-fhss3.2", "1.19.0-fhss3.3")).toBe(true);
    expect(updateDue("", "1.19.0")).toBe(false);
    expect(updateDue("1.19.0", undefined)).toBe(false);
  });
});

describe("CSV", () => {
  it("quotes, and defuses cells that look like formulas", () => {
    expect(csvCell("Base, camp")).toBe('"Base, camp"');
    expect(csvCell('Say "hi"')).toBe('"Say ""hi"""');
    expect(csvCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(csvCell("-5")).toBe("'-5");
    expect(csvCell(3)).toBe("3");
  });
  it("writes a header and one line per radio", () => {
    const [row] = buildFleet([e("!aaaa0001", "2026-12-01T10:00:00Z", "Base")]);
    const csv = fleetCsv([{ row, due: true, note: { owner: "Sam", place: "Hut", notes: "" } }]);
    const lines = csv.trim().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[0].startsWith("Name,System,Node")).toBe(true);
    expect(lines[1]).toContain("Base,Meshtastic,!aaaa0001");
    expect(lines[1]).toContain(",yes,");
    expect(lines[1]).toContain("Sam,Hut");
  });
});

describe("frequency hopping across the fleet", () => {
  const plan50 = "50,1,902.000,928.000,125.000,7,5";
  const plan64 = "64,1,902.000,928.000,125.000,7,5";
  const d = (role: string, hopping?: string): Details => ({ firmware: "", hardware: "", role, region: "", hopping });

  it("has nothing to say until a radio can hop", () => {
    expect(hoppingRollout([])).toBeNull();
    expect(hoppingRollout([{ name: "Mt", d: d("client") }, { name: "Old", d: d("companion", "") }])).toBeNull();
  });

  it("groups radios by plan and says which to move first", () => {
    const r = hoppingRollout([
      { name: "Tech1", d: d("companion", plan50) },
      { name: "Tech2", d: d("companion", plan50) },
      { name: "Tech3", d: d("companion", plan64) },
      { name: "Tech4", d: d("companion", "off") },
      { name: "Ridge", d: d("repeater", "off") },
      { name: "Hut", d: d("room server", plan50) },
      { name: "Old", d: d("repeater", "") },
      { name: "Mt", d: d("client") },
    ])!;
    expect(r.plans).toEqual([{ plan: plan50, names: ["Tech1", "Tech2", "Hut"] }, { plan: plan64, names: ["Tech3"] }]);
    expect(r.off).toEqual(["Tech4", "Ridge"]);
    expect(r.cannot).toEqual(["Old"]);
    // Ridge can hop but isn't on the main plan; Old can't hop at all.
    expect(r.infrastructureFirst).toEqual(["Ridge"]);
  });

  it("adds a hopping column to the spreadsheet", () => {
    const [row] = buildFleet([{ file: "a", node_id: "d00dfeed", name: "Ridge", read_at: "2026-12-01T10:00:00Z", system: "meshcore" } as never]);
    const lines = fleetCsv([{ row, d: d("repeater", plan50) }]).trim().split("\r\n");
    expect(lines[0]).toContain("Region or radio,Frequency hopping,Last read");
    expect(lines[1]).toContain(`"${plan50}"`);
    expect(fleetCsv([{ row, d: d("repeater", "") }])).toContain(",not supported,");
  });
});
