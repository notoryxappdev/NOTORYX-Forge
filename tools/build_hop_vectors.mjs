#!/usr/bin/env node
// Writes src/fhss.vectors.json: what the NOTORYX FHSS firmware's own code makes of a set of hopping plans.
// The tests hold src/fhss.ts to it, and other apps can read the same file. Run it again when the firmware changes:
//   node tools/build_hop_vectors.mjs <firmware folder> <RadioLib folder>
// Needs a C++ compiler. The tests only need the JSON file.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [firmware, radiolib] = process.argv.slice(2);
if (!firmware || !radiolib) { console.error("Usage: build_hop_vectors.mjs <firmware folder> <RadioLib folder>"); process.exit(2); }
const here = fileURLToPath(new URL(".", import.meta.url));

const US = "902,928,125,7,5";
const plans = [
  // Every way to write a plan
  `50,${US}`, `50,1,${US}`, `50,,${US}`, `50,default,${US}`, `50,default,default,${US}`, `50,1,,${US}`, `50,1,0,${US}`, `50,123,42,${US}`,
  "50, 1, 902.0, 928.00, 125.000, 7, 5", " 64,902.5,928,62.5,7,5", "050,00000902,928,125,07,5", `64,4294967295,4294967295,${US}`, `64,0,${US}`,
  // Can't be read
  "", "off", "50", "50,902,928,125,7", `50,1,2,3,${US}`, "50,902.0001,928,125,7,5", "50,902.,928,125,7,5", "50,.9,928,125,7,5", "50,902,,125,7,5", "50,902,928,125,7,5x",
  "50,902,928,125,x,5", `-5,${US}`, `5 0,${US}`, `50,-1,${US}`, `50,4294967296,${US}`, `50,1,4294967296,${US}`, `50,Default,${US}`, `256,${US}`, `300,${US}`,
  "50,902,4000001,125,7,5", "50,902,928,125,256,5", "50,902,928,125,7,", ",902,928,125,7,5",
  // Edges of what a radio accepts
  `0,${US}`, `1,${US}`, `2,${US}`, `128,${US}`, `129,${US}`, "50,137,150,125,7,5", "50,136.999,150,125,7,5", "50,2400,2500,125,7,5", "50,2400,2500.001,125,7,5",
  "50,928,902,125,7,5", "50,902,902,125,7,5", "52,902,928,500,7,5", "53,902,928,500,7,5", "50,902,928,0,7,5", "50,902,928,125,4,5", "50,902,928,125,5,5",
  "50,902,928,125,12,5", "50,902,928,125,13,5", "50,902,928,125,7,3", "50,902,928,125,7,4", "50,902,928,125,7,8", "50,902,928,125,7,9",
  "50,1,1,902,908.4,125,7,5", "50,1,1,902,908.35,125,7,5", "52,1,1,902,928,499.5,7,5",
  // The FCC switch
  "50,901.999,928,125,7,5", "50,902,928.001,125,7,5", "49,902,928,125,7,5", "49,902,928,249.999,7,5", "25,902,928,250,7,5", "24,902,928,250,7,5",
  "25,902,928,500,7,5", "50,902,928,500,7,5", "24,902,928,500,7,5", "25,902,928,500.001,7,5", "25,902,928,812.5,7,5",
  "50,902,903.25,7.8,5,5", "50,902,903.249,7.8,5,5", "50,1,1,902,928,20.8,5,5", "50,1,1,902,928,31.25,7,5", "50,902,928,62.5,9,5", "50,902,928,62.5,10,5",
  "50,902,928,125,10,5", "50,902,928,125,11,5", "25,902,928,250,11,5", "25,902,928,250,12,5", "50,433.05,434.79,31.25,7,5", "64,863,870,62.5,8,5",
];
const hops = ["50,1,902,928,125,7,5", "64,1,902,928,125,7,5", "50,122525,902,928,125,7,5", "50,123,42,902,928,125,7,5", "25,7,902,928,250,9,5",
  "64,4294967295,4294967295,902,928,125,8,8", "128,0,902,928,62.5,7,5", "2,1,902,928,125,7,5", "3,5,1,902,928,125,7,5", "10,1,5,863,870,31.25,9,7"];
const airtime = [];
for (let sf = 5; sf <= 12; sf++) for (const bw of [7.8, 10.4, 15.6, 20.8, 31.25, 41.7, 62.5, 125, 250, 500]) for (const cr of [5, 8]) airtime.push(`50,1,902,928,${bw},${sf},${cr}`);

// Takes one piece out of a source file, and stops if the file no longer looks the way this script expects.
const read = (dir, file) => readFileSync(join(dir, file), "utf8");
const piece = (text, pattern, what) => { const m = pattern.exec(text); if (!m) throw new Error(`Can't find ${what} in the source.`); return m[1] ?? m[0]; };
const header = read(firmware, "src/helpers/radiolib/RadioLibWrappers.h"), wrapper = read(firmware, "src/helpers/radiolib/RadioLibWrappers.cpp");
const preamble = piece(header, /static uint16_t preambleLengthForSF\([^\n]*\}/, "the preamble length");
piece(header, /exactAirtimeFor\(int len_bytes\) \{ return _radio->getTimeOnAir\(len_bytes\) \/ 1000 \+ 1; \}/, "the airtime rounding");
const tooSlow = piece(wrapper, /canEverSend\(exactAirtimeFor\(HOP_BEACON_LEN\)\)\) \{[^}]*?return ("[^"]*");/, "the beacon airtime check");
const sum = piece(read(radiolib, "src/modules/SX126x/SX126x.cpp"), /::calculateTimeOnAir\([\s\S]*?case RADIOLIB_MODEM_LORA: \{([\s\S]*?return\(\(symbolLength_us \* nSymbol_x4\) \/ 4\);)/, "the airtime sum");

const dir = mkdtempSync(join(tmpdir(), "hop-"));
let rows;
try {
  writeFileSync(join(dir, "from_firmware.h"), `${preamble}\nstatic const char* TOO_SLOW = ${tooSlow};\nstatic uint32_t libraryAirtimeUs(DR dr, PC pc, size_t len) {${sum}\n}\n`);
  execFileSync(process.env.CXX || "c++", ["-std=c++17", "-w", "-I", join(firmware, "src"), "-I", dir, join(here, "hop_vectors.cpp"), "-o", join(dir, "v")], { stdio: "inherit" });
  const jobs = [...plans.map((p) => `plan ${p}`), ...hops.map((p) => `hops ${p}`), ...airtime.map((p) => `airtime ${p}`)];
  rows = JSON.parse(execFileSync(join(dir, "v"), { input: jobs.join("\n") + "\n", encoding: "utf8" }));
} finally { rmSync(dir, { recursive: true }); }

// 500 kHz LoRa is wider than 500 kHz at 20 dB, over the limit in 47 CFR 15.247(a)(1)(i). Firmware up to 3.4 still
// takes it with the FCC switch on. Those rows say so in "fcc" and carry "intendedNew" until the firmware refuses them.
for (const r of rows) if (r.kind === "plan" && r.bwHz >= 500000 && r.fcc === null) r.intendedNew = "refused";
const of = (kind) => rows.filter((r) => r.kind === kind).map(({ kind: _, bwHz: __, ...r }) => r);
const bad = [...of("hops"), ...of("airtime")].find((r) => r.problem);
if (bad) throw new Error(`The firmware refuses ${bad.input}: ${bad.problem}`);
const valid = (kind) => of(kind).map(({ problem: _, ...r }) => r);

const lines = (list) => list.map((r) => `  ${JSON.stringify(r)}`).join(",\n");
writeFileSync(join(here, "../src/fhss.vectors.json"), `{
"about": "Made by tools/build_hop_vectors.mjs from the firmware's own code. Don't edit by hand. problem: why a radio refuses the plan. fcc: why it refuses with 'set fhss.rules fcc' on. intendedNew: what the FCC switch should say from the next firmware. hz: channels, lowest first. slots: the channel in each slot. ms: airtime by packet size. largest: longest packet the FCC switch sends.",
"hopScheduleSha256": "${createHash("sha256").update(read(firmware, "src/helpers/HopSchedule.h")).digest("hex")}",
"radioLib": "${JSON.parse(read(radiolib, "library.json")).version}",
"plans": [
${lines(of("plan"))}
],
"hops": [
${lines(valid("hops"))}
],
"airtime": [
${lines(valid("airtime"))}
]
}
`);
console.log(`Wrote ${plans.length} plans, ${hops.length} hop orders and ${airtime.length} airtimes.`);
