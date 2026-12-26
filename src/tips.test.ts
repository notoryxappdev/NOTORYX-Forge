import { expect, it } from "vitest";
import { CONNECT_TIPS, isConnectTrouble, REGION_NOTE } from "./tips";

it("offers tips for port and no-answer errors only", () => {
  for (const e of [
    "Couldn't open /dev/ttyUSB0. Is another app using it?", "The radio didn't answer", "Lost the connection to the radio",
    "Is this a Meshtastic radio?: No settings came back", "Couldn't put the board on COM3 into update mode (x).",
  ]) expect(isConnectTrouble(e), e).toBe(true);
  for (const e of [
    "The radio didn't answer the login. It may be out of range: try again, or from closer.", "This firmware is for an esp32s3 but the board on COM3 is an esp32. Nothing was written.",
  ]) expect(isConnectTrouble(e), e).toBe(false);
});

it("covers each thing to try, and doesn't claim to know the law", () => {
  const all = CONNECT_TIPS.join(" ");
  for (const w of ["finish starting", "data cable", "Close other apps", "another USB port", "dialout"]) expect(all).toContain(w);
  expect(REGION_NOTE).toMatch(/no universal/);
  expect(REGION_NOTE).toMatch(/doesn't decide what is legal/);
});
