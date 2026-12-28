import { describe, expect, it } from "vitest";
import {
  FHSS_DEFAULT, FHSS_US50, cycleSeconds, fhssText, frameAirtimeMs, hopKeyOk, maxBytesInSlot, maxOffsetKhz, newHopKey, parseFhss, parsePlan, planAdvisories,
  planProblem, planText, spacingHz, thousandths, trimThousandths,
} from "./fhss";

describe("hopping plan text", () => {
  it("prints the way the firmware does", () => {
    expect(planText(FHSS_US50)).toBe("50,1,902.000,928.000,125.000,7,5");
    expect(planText({ ...FHSS_US50, orderSeed: 123, spacingSeed: 42 })).toBe("50,123,42,902.000,928.000,125.000,7,5");
    expect(planText({ ...FHSS_DEFAULT, bwHz: 62500, lowKhz: 902500 })).toBe("64,1,902.500,928.000,62.500,7,5");
  });

  it("reads all three firmware forms", () => {
    expect(parsePlan("50,902,928,125,7,5")).toEqual(FHSS_US50);
    expect(parsePlan("50,,902,928,125,7,5")).toEqual(FHSS_US50);
    expect(parsePlan("50,default,902,928,125,7,5")).toEqual(FHSS_US50);
    expect(parsePlan("50,123,42,902,928,125,7,5")).toEqual({ ...FHSS_US50, orderSeed: 123, spacingSeed: 42 });
    expect(parsePlan(planText(FHSS_DEFAULT))).toEqual(FHSS_DEFAULT);
  });

  it("rejects text that isn't a plan", () => {
    for (const bad of ["", "off", "50,902,928,125,7", "50,1,2,3,902,928,125,7,5", "50,902.0000,928,125,7,5", "50,902,928,125,x,5", "-5,902,928,125,7,5"]) {
      expect(parsePlan(bad), bad).toBeUndefined();
    }
  });

  it("reads and writes the fhss setting", () => {
    const plan = planText(FHSS_US50);
    expect(parseFhss("off")).toEqual({ on: false, plan: FHSS_US50, mode: "auto" });
    expect(parseFhss(plan)).toEqual({ on: true, plan: FHSS_US50, mode: "auto" });
    expect(parseFhss(`${plan} leader`)).toEqual({ on: true, plan: FHSS_US50, mode: "leader" });
    expect(parseFhss(`${plan} sideways`)).toBeUndefined();
    expect(parseFhss(undefined)).toBeUndefined();
    expect(fhssText({ on: false, plan: FHSS_US50, mode: "leader" })).toBe("off");
    expect(fhssText({ on: true, plan: FHSS_US50, mode: "auto" })).toBe(plan);
    expect(fhssText({ on: true, plan: FHSS_US50, mode: "follow" })).toBe(`${plan} follow`);
  });

  it("converts numbers for input boxes", () => {
    expect(thousandths("62.5")).toBe(62500);
    expect(thousandths("abc")).toBeNaN();
    expect(trimThousandths(902000)).toBe("902");
    expect(trimThousandths(62500)).toBe("62.5");
  });
});

describe("hopping plan checks", () => {
  it("accepts the presets", () => {
    expect(planProblem(FHSS_US50)).toBeUndefined();
    expect(planProblem(FHSS_DEFAULT)).toBeUndefined();
  });

  it("names the first thing the firmware would refuse", () => {
    const bad = (p: object) => planProblem({ ...FHSS_DEFAULT, ...p });
    expect(bad({ count: 1 })).toMatch(/2 to 128/);
    expect(bad({ count: 129 })).toMatch(/2 to 128/);
    expect(bad({ count: NaN })).toMatch(/2 to 128/);
    expect(bad({ orderSeed: 4294967296 })).toMatch(/seeds/);
    expect(bad({ lowKhz: 928000, highKhz: 902000 })).toMatch(/range/);
    expect(bad({ bwHz: 0 })).toMatch(/bandwidth/);
    expect(bad({ bwHz: 500000 })).toMatch(/don't fit/);
    expect(bad({ sf: 13 })).toMatch(/spreading factor/);
    expect(bad({ cr: 9 })).toMatch(/coding rate/);
    expect(bad({ count: 52, bwHz: 499500, spacingSeed: 1 })).toMatch(/spacing seed/);
  });

  it("works out spacing, cycle and airtime", () => {
    expect(spacingHz(FHSS_US50)).toBe(520000);
    expect(cycleSeconds(FHSS_US50)).toBe(20);
    expect(cycleSeconds(FHSS_DEFAULT)).toBe(25.6);
    // The firmware documents +/-197 kHz for 50 channels at 125 kHz.
    expect(maxOffsetKhz(FHSS_US50)).toBe(197);
    // SF7 / 125 kHz / CR 4/5, 255 bytes: 414.25 symbols of 1.024 ms.
    expect(frameAirtimeMs(FHSS_US50, 255)).toBeCloseTo(424.19, 2);
    expect(maxBytesInSlot(FHSS_US50)).toBe(239);
    // The firmware's own long-frame test: 254 bytes at SF12 is 9806 ms.
    expect(frameAirtimeMs({ ...FHSS_DEFAULT, sf: 12 }, 254)).toBeCloseTo(9806, 0);
    expect(maxBytesInSlot({ ...FHSS_DEFAULT, sf: 12 })).toBe(0);
  });

  it("flags plans outside the US hopping rules", () => {
    expect(planAdvisories(FHSS_US50)).toEqual(["Packets over 239 bytes stay on one channel longer than 0.4 s."]);
    expect(planAdvisories({ ...FHSS_US50, count: 40 }).join()).toMatch(/at least 50/);
    expect(planAdvisories({ ...FHSS_US50, count: 24, bwHz: 250000 }).join()).toMatch(/at least 25/);
    expect(planAdvisories({ ...FHSS_US50, count: 25, bwHz: 250000 }).join()).not.toMatch(/at least/);
    expect(planAdvisories({ ...FHSS_US50, lowKhz: 860000, highKhz: 930000 }).join()).toMatch(/outside 902–928/);
    expect(planAdvisories({ ...FHSS_US50, count: 30, bwHz: 812500 }).join()).toMatch(/wider than 500 kHz/);
    expect(planAdvisories({ ...FHSS_US50, spacingSeed: 42 }).join()).toMatch(/spacing seed/);
    expect(planAdvisories({ ...FHSS_DEFAULT, sf: 12 }).join()).toMatch(/Every packet/);
  });
});

describe("hopping key", () => {
  it("makes keys the radio accepts, a new one each time", () => {
    const a = newHopKey(), b = newHopKey();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(hopKeyOk(a) && hopKeyOk(a.toUpperCase())).toBe(true);
    for (const bad of ["", "off", a.slice(1), a + "0", "g" + a.slice(1)]) expect(hopKeyOk(bad)).toBe(false);
  });
});
