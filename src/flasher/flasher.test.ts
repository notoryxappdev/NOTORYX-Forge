import { describe, expect, it } from "vitest";
import { appFile, FakeBoard, fullFile, part, TABLE } from "./fakeBoard";
import { partitions, readImage } from "./image";
import { md5 } from "./md5";
import { checkFit, explain, FlashSession, type Stage } from "./session";

const text = (s: string) => new TextEncoder().encode(s);

describe("md5", () => {
  it("matches the published test values", () => {
    expect(md5(text(""))).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(md5(text("abc"))).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(md5(text("12345678901234567890123456789012345678901234567890123456789012345678901234567890"))).toBe("57edf4a22be3c955ac49da2e2107b67a");
    // Lengths around the padding edge.
    expect(md5(new Uint8Array(55).fill(97))).toBe("ef1772b6dff9a122358552954ad0df65");
    expect(md5(new Uint8Array(56).fill(97))).toBe("3b0c8ac703f828b04c6c197006d17218");
    expect(md5(new Uint8Array(64).fill(97))).toBe("014842d480b571495a4a0363793f7367");
  });
});

describe("reading a firmware file", () => {
  it("tells full installs from updates and finds the chip", () => {
    expect(readImage("a.bin", appFile(9))).toMatchObject({ kind: "update", chip: "ESP32-S3" });
    expect(readImage("a.bin", fullFile(9))).toMatchObject({ kind: "full", chip: "ESP32-S3", needsFlash: 0x7f0000 });
    expect(readImage("a.bin", fullFile(0))).toMatchObject({ kind: "full", chip: "ESP32" });
  });
  it("refuses files that would leave a board not starting", () => {
    expect(() => readImage("a.uf2", appFile())).toThrow(/\.bin/);
    expect(() => readImage("a.bin", new Uint8Array(0))).toThrow(/empty/);
    expect(() => readImage("littlefs.bin", new Uint8Array(200_000).fill(0xff))).toThrow(/doesn't look like/);
    expect(() => readImage("bleota.bin", appFile(9, 40_000, "MeshtasticOTA"))).toThrow(/updater/);
    expect(() => readImage("bleota-c3.bin", appFile(5, 40_000, "Meshtastic-OTA"))).toThrow(/updater/);
    expect(() => readImage("cut.bin", fullFile().slice(0, 0xf000))).toThrow(/damaged/);
    expect(() => readImage("new.bin", appFile(99))).toThrow(/doesn't know/);
  });
  it("reads partition names and stops at the end of the table", () => {
    const t = new Uint8Array(0xc00).fill(0xff);
    TABLE.forEach((e, i) => t.set(e, i * 32));
    expect(partitions(t).map((p) => p.name)).toEqual(["nvs", "app0", "spiffs"]);
  });
  it("checks the chip and flash size", () => {
    expect(() => checkFit({ chip: "ESP32-C3", flashBytes: 8 << 20 }, readImage("a.bin", appFile()))).toThrow(/for an ESP32-S3 but the board is an ESP32-C3/);
    expect(() => checkFit({ chip: "ESP32-S3", flashBytes: 4 << 20 }, readImage("a.bin", fullFile()))).toThrow(/has 4 MB/);
  });
});

// The real esptool-js against a pretend board. No real radio is involved.
describe("flashing a pretend board", () => {
  const run = async (b: FakeBoard, data: Uint8Array) => {
    const log: string[] = [], stages: Stage[] = [];
    const s = await FlashSession.connect(b.port, (l) => log.push(l));
    try { await s.flash(readImage("a.bin", data), (st) => { if (stages[stages.length - 1] !== st) stages.push(st); }); }
    finally { await s.close(); }
    return { s, log, stages };
  };

  it("full install: erases, writes at 0, checks and restarts", async () => {
    const b = new FakeBoard();
    b.flash.fill(0x55);
    const file = fullFile();
    const { s, log, stages } = await run(b, file);
    expect(s.board).toEqual({ chip: "ESP32-S3", flashBytes: 8 << 20 });
    expect(stages).toEqual(["checking", "erasing", "writing", "restarting"]);
    expect(md5(b.flash.slice(0, file.length))).toBe(md5(file));
    expect(b.flash[0x700000]).toBe(0xff);
    expect(b.open_).toBe(false);
    // Reset pulled low then released, with BOOT released both times.
    expect(b.signals.slice(-2)).toEqual([{ dataTerminalReady: false, requestToSend: true }, { dataTerminalReady: false, requestToSend: false }]);
    expect(log.join("\n")).toContain("Hash of data verified");
    expect(log.join("\n")).not.toMatch(/MAC/i);
  }, 20_000);

  it("update: writes only the app, where the board keeps it", async () => {
    const b = new FakeBoard();
    b.flash.fill(0x55);
    [part(1, 2, 0x9000, 0x5000, "nvs"), part(0, 0x10, 0x20000, 0x300000, "app"), part(255, 255, 0, 0, "")].forEach((e, i) => b.flash.set(e, 0x8000 + i * 32));
    const file = appFile();
    await run(b, file);
    expect(b.ops).not.toContain(0xd0);
    expect(md5(b.flash.slice(0x20000, 0x20000 + file.length))).toBe(md5(file));
    expect(b.flash[0x9000]).toBe(0x55);
    expect(b.flash[0x1ffff]).toBe(0x55);
    expect(b.flash[0x20000 + file.length]).toBe(0x55);
  }, 20_000);

  it("writes nothing when the chip, flash size or board layout is wrong", async () => {
    const c3 = new FakeBoard(), small = new FakeBoard({ flashId: 0x16 }), blank = new FakeBoard();
    await Promise.all([
      expect(run(c3, appFile(5))).rejects.toThrow(/Nothing was written/),
      expect(run(small, fullFile())).rejects.toThrow(/Nothing was written/),
      expect(run(blank, appFile())).rejects.toThrow(/no firmware to update/),
    ]);
    for (const b of [c3, small, blank]) for (const op of [0xd0, 0x02, 0x10, 0x11]) expect(b.ops).not.toContain(op);
  }, 20_000);

  it("says so when the board doesn't hold what was written", async () => {
    await expect(run(new FakeBoard({ corrupt: true }), fullFile())).rejects.toThrow(/doesn't match the file.*flash it again/);
  }, 20_000);

  it("explains a busy port and a silent board, and lets go of the port", async () => {
    const quiet = new FakeBoard({ silent: true });
    const fail = (b: FakeBoard) => FlashSession.connect(b.port, () => {}).then(() => "connected", explain);
    const [busy, silent] = await Promise.all([fail(new FakeBoard({ inUse: true })), fail(quiet)]);
    expect(busy).toMatch(/Another app/);
    expect(silent).toMatch(/BOOT button/);
    expect(quiet.open_).toBe(false);
  }, 40_000);
});
