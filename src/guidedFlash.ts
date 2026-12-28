// One guided action: detect, back up, flash, check, restore, verify. The job
// remembers how far it got, so a failed step can be tried again from where it
// stopped, and nothing is flashed until the backup has been read back.
// Pure logic, tested against pretend radios in guidedFlash.test.ts.
import { SAFE_LINK } from "./keyGuard";
import { messageOf, restoreBackup, saveBackup, settled, takeBackup, type RadioBackup, type RadioIo, type RestoreReport, type System } from "./backup";
import type { McState } from "./mc";
import type { EspMode, EspPlan, EspResult, FirmwareTarget, RadioState, Target, Uf2Drive } from "./types";
import { compareVersions, type UpdateMatch } from "./updates";

export interface FlashIo extends RadioIo {
  connect(t: Target): Promise<{ id: string; state: RadioState }>;
  mcConnect(t: Target): Promise<{ id: string; state: McState }>;
  disconnect(id: string): Promise<void>;
  mcDisconnect(id: string): Promise<void>;
  espPlan(system: string, t: FirmwareTarget, platform: string, mode: EspMode): Promise<EspPlan>;
  espFlash(packRoot: string, port: string, system: string, t: FirmwareTarget, platform: string, mode: EspMode): Promise<EspResult>;
  firmwareUpdate(id: string, system: string, packRoot: string, board: string, variant: string | null): Promise<{ method: string; port: string }>;
  uf2Drives(): Promise<Uf2Drive[]>;
  flashUf2(packRoot: string, file: string, sha256: string, drive: string): Promise<void>;
}

export type Step = "detect" | "backup" | "flash" | "check" | "restore" | "verify";
export const STEPS: { id: Step; label: string }[] = [
  { id: "detect", label: "Read the radio" },
  { id: "backup", label: "Back up and check the file" },
  { id: "flash", label: "Install the firmware" },
  { id: "check", label: "Check the new firmware" },
  { id: "restore", label: "Restore identity and settings" },
  { id: "verify", label: "Read back and compare" },
];

export interface Job {
  /** The open radio's id, and its USB port. */
  id: string;
  port: string;
  system: System;
  match: UpdateMatch;
  packRoot: string;
  mode: EspMode;
  /** Where the job is: the step to run next. */
  at: Step | "done";
  backup?: RadioBackup;
  path?: string;
  /** The backup file was saved and read back. Nothing is flashed until it's true. */
  saved: boolean;
  /** Writing may have begun, so the radio may no longer be as it was. */
  touched: boolean;
  /** Forge has let go of the radio (its id is no longer open). */
  released: boolean;
  /** The radio is back on a version the pack doesn't have; the user may restore anyway. */
  wrongVersion: boolean;
  state?: RadioState | McState;
  report?: RestoreReport;
}

export const newJob = (j: Pick<Job, "id" | "port" | "system" | "match" | "packRoot">): Job => ({ ...j, mode: "update", at: "detect", saved: false, touched: false, released: false, wrongVersion: false });

/** Whether Forge has a full install for this build: ESP32 boards with the whole image in the pack. */
export const canErase = (m: UpdateMatch) => m.how === "esp" && m.target.files.some((f) => f.part === (m.system === "meshtastic" ? "factory" : "merged"));

/** Step 1. Reads the radio and works out whether its identity can be saved. Nothing changes. */
export async function detect(io: FlashIo, job: Job): Promise<void> {
  // Flashing needs a cable, so the keys only ever cross USB here.
  job.backup = await takeBackup(io, job.id, job.system, SAFE_LINK);
  job.at = "backup";
}

export interface RunOptions {
  /** The passphrase, needed until the backup is saved. */
  pass: string;
  /** The user agreed to go on although the identity can't be saved. */
  withoutIdentity: boolean;
  /** The user agreed to restore although the firmware version isn't the expected one. */
  anyVersion?: boolean;
  onStep?: (s: Step) => void;
  /** Something the user has to do now, or null when that's over. */
  onAsk?: (msg: string | null) => void;
  /** Forge let go of the radio, and opened it again. */
  onClosed?: () => void;
  onReopened?: (state: RadioState | McState) => void;
}

/** Run the job from where it is to the end. On a failure the job stays at the step that failed; call again to go on. */
export async function run(io: FlashIo, job: Job, o: RunOptions): Promise<RestoreReport> {
  while (job.at !== "done") {
    const step = job.at;
    o.onStep?.(step);
    if (step === "detect") await detect(io, job);
    else if (step === "backup") { await backUp(io, job, o); job.at = "flash"; }
    else if (step === "flash") { await flash(io, job, o); job.at = "check"; }
    else if (step === "check") { await check(io, job, o); job.at = "restore"; }
    else { await restore(io, job, o); job.at = "done"; }
  }
  return job.report!;
}

async function backUp(io: FlashIo, job: Job, o: RunOptions) {
  if (!job.path) throw new Error("Choose where to save the backup first.");
  // Read again: the radio may have changed while the user was typing.
  const b = await takeBackup(io, job.id, job.system, SAFE_LINK);
  job.backup = b;
  if (!b.identity.held && !o.withoutIdentity) throw new Error(`This radio's identity can't be saved. ${b.identity.why ?? ""} Nothing was changed.`);
  await saveBackup(io, job.path, b, o.pass);
  job.saved = true;
}

const platformOf = (job: Job) => job.match.target.platform ?? "";

async function flash(io: FlashIo, job: Job, o: RunOptions) {
  if (!job.saved) throw new Error("The backup hasn't been checked yet.");
  const t = job.match.target;
  if (job.match.how === "esp") {
    await io.espPlan(job.system, t, platformOf(job), job.mode); // throws before the radio is let go
    if (!job.released) {
      await (job.system === "meshtastic" ? io.disconnect(job.id) : io.mcDisconnect(job.id));
      job.released = true; o.onClosed?.();
      await io.wait(500);
    }
    job.touched = true;
    await io.espFlash(job.packRoot, job.port, job.system, t, platformOf(job), job.mode);
    return;
  }
  if (job.mode === "full") throw new Error("Forge has no full install for this board.");
  if (!job.released) {
    let r;
    job.touched = true;
    try { r = await io.firmwareUpdate(job.id, job.system, job.packRoot, t.board, t.variant ?? null); }
    finally { job.released = true; o.onClosed?.(); }
    if (r.method !== "needs_reset") return;
  }
  await copyUf2(io, job, o);
}

/** Wait for the board's update drive after a double-tap on reset, then copy the firmware to it. */
async function copyUf2(io: FlashIo, job: Job, o: RunOptions) {
  const uf2 = job.match.target.files.find((f) => f.part === "uf2")!;
  o.onAsk?.("Double-tap the radio's reset button now. Forge is watching for its update drive.");
  try {
    for (let i = 0; i < 180; i++) {
      const d = await io.uf2Drives();
      if (d.length > 1) throw new Error("More than one board is in update mode. Unplug the others, then try again.");
      if (d.length === 1) { o.onAsk?.(null); await io.flashUf2(job.packRoot, uf2.file, uf2.sha256, d[0].path); return; }
      await io.wait(1000);
    }
    throw new Error("No board in update mode showed up. Double-tap reset, then try again.");
  } finally { o.onAsk?.(null); }
}

const versionOf = (system: System, st: RadioState | McState) => (system === "meshtastic" ? String((st as RadioState).metadata.firmware_version ?? "") : (st as McState).firmware);

/** Get the radio back after a restart, whether or not Forge still has it open. */
async function reopen(io: FlashIo, job: Job): Promise<RadioState | McState> {
  const t: Target = { kind: "serial", port: job.port };
  const mt = job.system === "meshtastic";
  // Nothing to close, usually; but a failed update can leave the old connection behind.
  await (mt ? io.disconnect(job.id) : io.mcDisconnect(job.id)).catch(() => {});
  const r = await settled(io, () => (mt ? io.connect(t) : io.mcConnect(t)) as Promise<{ id: string; state: RadioState | McState }>, 150_000);
  job.id = r.id;
  return r.state;
}

async function check(io: FlashIo, job: Job, o: RunOptions) {
  let st: RadioState | McState;
  if (job.released) {
    await io.wait(4000);
    try { st = await reopen(io, job); }
    catch (e) { throw new Error(`The radio didn't come back on ${job.port}. ${messageOf(e)}`); }
    job.released = false;
    o.onReopened?.(st);
  } else st = job.system === "meshtastic" ? await io.read(job.id) : await io.mcRead(job.id);
  job.state = st;

  // Make sure it's the same radio before its identity is written to it. A full
  // install gives a MeshCore radio a new identity, so there only the board can be compared.
  const b = job.backup!;
  const same = job.system === "meshcore" && job.mode === "full" ? (st as McState).board === b.meshcore!.board : st.node_id === b.node_id;
  if (!same) {
    await (job.system === "meshtastic" ? io.disconnect(job.id) : io.mcDisconnect(job.id)).catch(() => {});
    job.released = true; o.onClosed?.();
    throw new Error(`A different radio (${st.node_id}) answered on ${job.port}. Nothing was written to it. Plug ${b.name} back in and try again.`);
  }

  const now = versionOf(job.system, st);
  // Custom firmware can share the official release's number, so still being on it counts as not installed.
  job.wrongVersion = compareVersions(now, job.match.available) !== 0 || (job.match.status === "custom" && now === job.match.installed);
  if (job.wrongVersion && !o.anyVersion) throw new Error(`The radio came back on ${now || "an unknown version"}, not ${job.match.available}. The new firmware may not have been installed.`);
}

async function restore(io: FlashIo, job: Job, o: RunOptions) {
  job.report = await restoreBackup(io, job.id, job.backup!, SAFE_LINK, (p) => o.onStep?.(p));
  job.state = job.report.state;
  o.onReopened?.(job.state);
}

/** Start the flash step again after the check found the wrong firmware or no radio. */
export async function flashAgain(io: FlashIo, job: Job, onClosed?: () => void) {
  if (!job.released) {
    // The open session is dropped here so a UF2 board goes by its reset button, which works from any firmware.
    await (job.system === "meshtastic" ? io.disconnect(job.id) : io.mcDisconnect(job.id));
    job.released = true; onClosed?.();
  }
  job.wrongVersion = false;
  job.at = "flash";
}

// ---------- A restore that's still owed ----------

const PENDING = "forge.pendingRestore";
/** Where the backup of a radio is whose flash hasn't finished. No secrets: just the path and the name. */
export interface Pending { path: string; name: string; system: System; at: string }
export function pendingRestore(): Pending | null {
  try { const v = JSON.parse(localStorage.getItem(PENDING) ?? "null"); return v && typeof v.path === "string" && typeof v.name === "string" ? v : null; } catch { return null; }
}
export function setPendingRestore(p: Pending | null) {
  try { if (p) localStorage.setItem(PENDING, JSON.stringify(p)); else localStorage.removeItem(PENDING); } catch { /* private window */ }
}
