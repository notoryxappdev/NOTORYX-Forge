import { describe, expect, it } from "vitest";
import { MAX_COMMAND, MAX_SAVED, carriesSecret, cleanSaved, commandProblem, commandWarnings, notRun, onlyReads } from "./commands";

const here = { remote: false, network: false };
const mesh = { remote: true, network: false };

describe("typed commands", () => {
  it("takes anything a custom firmware might use", () => {
    for (const c of ["sparkle on", "unicorn.mode 3", "set glitter 50%", "ver", "héllo"]) {
      expect(commandProblem(c)).toBeUndefined();
      expect(commandWarnings(c, here)).toEqual([]);
      expect(commandWarnings(c, mesh)).toEqual([]);
    }
  });
  it("refuses what the radio can't take", () => {
    expect(commandProblem("a\nb")).toMatch(/one command/);
    expect(commandProblem("x".repeat(MAX_COMMAND))).toBeUndefined();
    expect(commandProblem("x".repeat(MAX_COMMAND + 1))).toMatch(/160 bytes/);
    expect(commandProblem("é".repeat(80))).toMatch(/160 bytes/);
  });
  it("warns before the ones that can do harm", () => {
    for (const c of ["erase", "ERASE", "factory reset", "factoryreset", "reboot", "clkreboot", "poweroff", "start ota", "set prv.key 00", "get prv.key", "password x"]) {
      expect(commandWarnings(c, here).length, c).toBeGreaterThan(0);
    }
    expect(commandWarnings("get prv.key", { remote: false, network: true }).join()).toMatch(/unencrypted/);
  });
  it("warns about losing a radio only over the mesh", () => {
    for (const c of ["set radio 915,250,10,5", "set freq 915", "tempradio 915,250,10,5,10", "set fhss off", "set repeat off", "set tx 2"]) {
      expect(commandWarnings(c, here), c).toEqual([]);
      expect(commandWarnings(c, mesh).join(), c).toMatch(/out of reach/);
    }
    expect(commandWarnings("get radio", mesh)).toEqual([]);
  });
  it("knows which commands only read", () => {
    for (const c of ["get name", "ver", "clock", "stats-core", "neighbors"]) expect(onlyReads(c), c).toBe(true);
    for (const c of ["set name x", "clock sync", "sparkle", "version2"]) expect(onlyReads(c), c).toBe(false);
  });
  it("never saves passwords or keys", () => {
    for (const c of ["password hunter2", "set guest.password x", "set prv.key 00", "set fhss.key 00", "wifi.passwd x", "set pin 123456"]) expect(carriesSecret(c), c).toBe(true);
    for (const c of ["get guest.password", "sparkle on", "set name Pine", "set spin 3"]) expect(carriesSecret(c), c).toBe(false);
    expect(cleanSaved(["ver", " ver ", "", 3, "password x", "a\nb", "sparkle on"])).toEqual(["ver", "sparkle on"]);
    expect(cleanSaved("nope")).toEqual([]);
    expect(cleanSaved(Array.from({ length: 50 }, (_, i) => `c${i}`))).toHaveLength(MAX_SAVED);
  });
  it("knows when the radio didn't run a command", () => {
    for (const text of ["Unknown command", "unknown command: sparkel", "Error: unknown command", "unknown config: x"]) expect(notRun({ status: "reply", text }), text).toBe(true);
    expect(notRun({ status: "refused", text: "" })).toBe(true);
    for (const text of ["OK", "", "> 22", "set, 2 unknown command slots left"]) expect(notRun({ status: "reply", text }), text).toBe(false);
  });
});
