// Backups of a whole radio: its identity (keys) and every setting, in one
// passphrase-locked file, and putting them back. Everything that touches a
// radio goes through `RadioIo`, so it's tested against pretend radios in
// guidedFlash.test.ts.
import { changes as mtDiff, clone, isSecretPath, planFor } from "./model";
import { draftOfMc, labelOf, mcChanges, planForMc, unsavedIn, type McDraft, type McPlan, type McState, type McWriteResult } from "./mc";
import type { KeyLink } from "./keyGuard";
import { isSealed, seal, unseal } from "./share";
import type { Change, Json, Obj, Plan, RadioState, WriteResult } from "./types";

export type System = "meshtastic" | "meshcore";

export interface RadioBackup {
  kind: "notoryx-forge-backup";
  version: 1;
  system: System;
  made: string;
  name: string;
  node_id: string;
  firmware: string;
  hardware: string;
  /** `held` is true only when the private key is here and belongs to `public_key`. */
  identity: { held: boolean; public_key: string; why?: string };
  /** MeshCore: the private key (hex). Meshtastic keeps it with the Security settings. */
  private_key?: string;
  /** Settings the radio has that Forge can't read well enough to put in the file. */
  missing: string[];
  meshtastic?: RadioState;
  meshcore?: McState;
}

/** What backing up and restoring need from the app, or from a pretend radio in the tests. */
export interface RadioIo {
  read(id: string): Promise<RadioState>;
  write(id: string, plan: Plan): Promise<WriteResult>;
  unknownSections(id: string): Promise<string[]>;
  mcRead(id: string): Promise<McState>;
  mcWrite(id: string, plan: McPlan): Promise<McWriteResult>;
  mcExportKey(id: string, networkOk: boolean): Promise<string | null>;
  mcImportKey(id: string, privateKey: string, publicKey: string, networkOk: boolean): Promise<McState>;
  keyPairOk(system: System, privateKey: string, publicKey: string): Promise<boolean>;
  backupSave(path: string, text: string): Promise<void>;
  backupLoad(path: string): Promise<string>;
  wait(ms: number): Promise<void>;
}

/** Keep trying while a radio restarts: its port goes away and comes back. */
export async function settled<T>(io: Pick<RadioIo, "wait">, fn: () => Promise<T>, forMs = 60_000, every = 3000): Promise<T> {
  for (let spent = 0; ; spent += every) {
    try { return await fn(); } catch (e) { if (spent >= forMs) throw e; }
    await io.wait(every);
  }
}

/** The app reports problems as plain strings, everything else as Errors. */
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const text = (v: Json | undefined) => (typeof v === "string" ? v : "");

// ---------- Making a backup ----------

/** Nothing is asked of the radio, or sent to it, until the user has accepted a link others could read. */
function mayCross(link: KeyLink) {
  if (link.risk && !link.agreed) throw new Error(link.risk);
}

/** Read the radio again and turn it into a backup. Throws when the read isn't complete enough to rely on. */
export async function takeBackup(io: RadioIo, id: string, system: System, link: KeyLink, made = new Date().toISOString()): Promise<RadioBackup> {
  mayCross(link);
  if (system === "meshtastic") {
    const st = await io.read(id);
    const gaps = mtGaps(st);
    if (gaps.length) throw new Error(`The radio didn't send everything (missing: ${gaps.join(", ")}), so there's no complete backup. Try again.`);
    const sec = st.config.security ?? {};
    const priv = text(sec.private_key), pub = text(sec.public_key) || text(st.owner.public_key);
    let why: string | undefined;
    if (!priv || !pub) why = st.owner.is_licensed ? "This radio is in licensed (amateur) mode and has no identity key." : "The radio didn't give out its private key.";
    else if (!(await io.keyPairOk("meshtastic", priv, pub))) why = "The private key the radio gave doesn't belong to its public key.";
    return {
      kind: "notoryx-forge-backup", version: 1, system, made, name: text(st.owner.long_name) || st.node_id, node_id: st.node_id,
      firmware: text(st.metadata.firmware_version), hardware: text(st.metadata.hw_model) || text(st.owner.hw_model),
      identity: { held: !why, public_key: pub, ...(why ? { why } : {}) }, missing: await io.unknownSections(id), meshtastic: st,
    };
  }
  // MeshCore has no "that was everything" marker, and a setting that times out
  // is just left out. Two reads that agree show nothing was dropped.
  const first = await io.mcRead(id), st = await io.mcRead(id);
  const gaps = mcGaps(st);
  if (gaps.length) throw new Error(`The radio didn't send everything (missing: ${gaps.join(", ")}), so there's no complete backup. Try again.`);
  if (first.public_key !== st.public_key || mcChanges(first, draftOfMc(st)).length || Object.keys(first.settings).length !== Object.keys(st.settings).length) {
    throw new Error("Two reads of the radio didn't agree, so there's no reliable backup. Try again.");
  }
  let priv: string | null = null, why: string | undefined;
  try { priv = await io.mcExportKey(id, link.agreed); } catch (e) { why = `The radio didn't give out its private key (${messageOf(e)}).`; }
  if (!priv) why ??= "This firmware doesn't give out its private key.";
  else if (!(await io.keyPairOk("meshcore", priv, st.public_key))) { priv = null; why = "The private key the radio gave doesn't belong to its public key."; }
  return {
    kind: "notoryx-forge-backup", version: 1, system, made, name: st.settings.name || st.node_id, node_id: st.node_id, firmware: st.firmware, hardware: st.board,
    identity: { held: !!priv, public_key: st.public_key, ...(why ? { why } : {}) }, ...(priv ? { private_key: priv } : {}), missing: [], meshcore: st,
  };
}

function mtGaps(st: RadioState): string[] {
  const out: string[] = [];
  if (!st.owner || !text(st.owner.long_name)) out.push("owner");
  for (const s of ["device", "lora", "security"]) if (!st.config[s]) out.push(`${s} settings`);
  if (st.channels.length < 8) out.push("channels");
  return out;
}

function mcGaps(st: McState): string[] {
  const out: string[] = [];
  if (!/^[0-9a-f]{64}$/i.test(st.public_key)) out.push("public key");
  for (const k of ["name", "radio"]) if (!st.settings[k]) out.push(labelOf(k).toLowerCase());
  if (st.kind === "companion" && st.channels.length < st.max_channels) out.push("channels");
  return out;
}

/** Lock the backup, save it, then open the saved file the way a restore would and compare. */
export async function saveBackup(io: RadioIo, path: string, b: RadioBackup, pass: string): Promise<void> {
  const body = JSON.stringify(b);
  await io.backupSave(path, JSON.stringify(await seal(body, pass, "backup"), null, 1));
  let back: string;
  try { back = await unlockText(await io.backupLoad(path), pass); }
  catch (e) { throw new Error(`The backup was saved but couldn't be read back: ${messageOf(e)}`); }
  if (back !== body) throw new Error("The backup file doesn't match what was read from the radio.");
  await checkBackup(io, parseBackup(back));
}

async function unlockText(file: string, pass: string): Promise<string> {
  let v: unknown;
  try { v = JSON.parse(file); } catch { v = null; }
  if (!isSealed(v) || v.holds !== "backup") throw new Error("That file isn't a Forge backup.");
  return unseal(v, pass);
}

/** Open a backup file. Throws in plain words for a wrong passphrase, a damaged file or a key that doesn't fit. */
export async function openBackup(io: RadioIo, path: string, pass: string): Promise<RadioBackup> {
  const b = parseBackup(await unlockText(await io.backupLoad(path), pass));
  await checkBackup(io, b);
  return b;
}

export function parseBackup(body: string): RadioBackup {
  const b = JSON.parse(body) as RadioBackup;
  if (!b || typeof b !== "object" || b.kind !== "notoryx-forge-backup") throw new Error("That file isn't a Forge backup.");
  if (b.version !== 1) throw new Error("This backup is from a newer Forge. Update Forge to open it.");
  const whole = b.system === "meshtastic" ? !!b.meshtastic && !mtGaps(b.meshtastic).length : b.system === "meshcore" && !!b.meshcore && !mcGaps(b.meshcore).length;
  if (!whole || !b.identity || !Array.isArray(b.missing)) throw new Error("This backup is damaged: parts of the radio are missing from it.");
  return b;
}

const privateKeyOf = (b: RadioBackup) => (b.system === "meshtastic" ? text(b.meshtastic!.config.security?.private_key) : b.private_key ?? "");

async function checkBackup(io: RadioIo, b: RadioBackup) {
  if (b.identity.held && !(await io.keyPairOk(b.system, privateKeyOf(b), b.identity.public_key))) throw new Error("This backup is damaged: its private and public keys don't belong together.");
}

/** What a radio loses for good in a full install, because no backup can hold it. */
export function notInBackup(b: RadioBackup): string[] {
  const out = b.missing.map((m) => `Settings in ${m} that are newer than this Forge`);
  if (b.system === "meshtastic") out.push("The nodes it has heard, and stored messages", "Canned messages, the ringtone, and choices made in the on-screen menu");
  else if (b.meshcore!.kind === "companion") out.push("Its contacts and stored messages");
  else out.push("The admin password (radios never give it out, so it goes back to the firmware's default)", "Its access list, and posts on a room server", "Settings Forge doesn't show");
  return out;
}

// ---------- Restoring ----------

export interface RestoreReport {
  /** "same": the radio already had it. "not-held": the backup has no private key. "failed": the radio wouldn't take it. */
  identity: "restored" | "same" | "not-held" | "failed";
  identityWhy?: string;
  /** Areas put back, in plain words. */
  restored: string[];
  /** What the backup holds that the radio doesn't have now. */
  notRestored: { what: string; why: string }[];
  /** The radio as it was read at the very end. */
  state: RadioState | McState;
}
export type RestorePhase = "restore" | "verify";

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
/** `top` laid over `base`, so a setting `top` has never heard of keeps its value. */
function over(base: Obj, top: Obj): Obj {
  const out = clone(base);
  for (const [k, v] of Object.entries(top)) out[k] = isObj(v) && isObj(out[k]) ? over(out[k] as Obj, v) : clone(v);
  return out;
}

const blank = (v: Json | undefined): boolean => v == null || v === false || v === 0 || v === "" || v === "0" || (Array.isArray(v) ? !v.length : isObj(v) && Object.values(v).every(blank));
/** Sections Forge never writes. */
const NEVER = ["sessionkey", "device_ui"];
const NOT_SAVED = "The radio is using it but couldn't save it, so a restart will undo it.";
const NO_SUCH = "This firmware doesn't have it.";

/** What a Meshtastic radio should look like after a restore, and what has nowhere to go. */
export function restoreTarget(b: RadioBackup, now: RadioState): { want: Plan; homeless: { what: string; why: string }[] } {
  const was = b.meshtastic!;
  const homeless: { what: string; why: string }[] = [];
  const sections = (area: "config" | "module_config") => {
    const out = clone(now[area]);
    for (const [k, v] of Object.entries(was[area])) {
      if (NEVER.includes(k)) continue;
      if (out[k]) out[k] = over(out[k], v);
      else if (!blank(v)) homeless.push({ what: `${nice(k)} settings`, why: NO_SUCH });
    }
    return out;
  };
  const want: Plan = { owner: over(now.owner, was.owner), config: sections("config"), module_config: sections("module_config"), channels: clone(now.channels) };
  // These describe the board itself, whatever the backup says.
  for (const k of ["id", "macaddr", "hw_model"]) { if (k in now.owner) want.owner![k] = clone(now.owner[k]); else delete want.owner![k]; }
  if (!b.identity.held) {
    // Never write a blank private key: the radio would answer by making a new one.
    for (const k of ["private_key", "public_key"]) if (want.config.security) want.config.security[k] = clone(now.config.security?.[k] ?? "");
    want.owner!.public_key = clone(now.owner.public_key ?? "");
  }
  for (const c of was.channels) {
    const at = want.channels.findIndex((x, i) => Number(x.index ?? i) === Number(c.index ?? 0));
    if (at >= 0) want.channels[at] = over(want.channels[at], c);
    else if (c.role && c.role !== "DISABLED") homeless.push({ what: `Channel ${Number(c.index ?? 0)}`, why: "This firmware has fewer channel slots." });
  }
  return { want, homeless };
}

const nice = (k: string) => k.replace(/_/g, " ");
/** The part of the radio a changed path belongs to, in words. */
function areaOf(path: string): string {
  if (/private_key|config\.security\.public_key/.test(path)) return "Identity";
  if (path.startsWith("owner")) return "Name and owner";
  const ch = path.match(/^channel\[?\s*(\d+)/);
  if (ch) return `Channel ${ch[1]}`;
  const m = path.match(/^(?:module_)?config\.([^.]+)/);
  return m ? `${nice(m[1])} settings` : path;
}
const areas = (cs: Change[]) => [...new Set(cs.map((c) => areaOf(c.path)))].filter((a) => a !== "Identity");
const leaf = (path: string) => `${areaOf(path)}: ${nice(path.split(".").pop()!)}`;
const kept = (c: Change) => (isSecretPath(c.path) || c.from === "•••" ? "The radio has a different value." : `The radio reports ${c.from === null || c.from === "" ? "nothing" : JSON.stringify(c.from)}.`);

/** Differences that matter: the owner's copy of the public key follows the Security settings by itself. */
const mtLeft = (st: RadioState, want: Plan) => mtDiff(st, want).filter((c) => c.path !== "owner.public_key" && !NEVER.some((n) => c.path.startsWith(`config.${n}`)));
const emptyPlan = (p: Plan) => !p.owner && !Object.keys(p.config).length && !Object.keys(p.module_config).length && !p.channels.length;

/**
 * Put a backup onto an open radio, then read the radio again and compare.
 * Safe to run again after a failure: only what still differs is written.
 */
export async function restoreBackup(io: RadioIo, id: string, b: RadioBackup, link: KeyLink, on: (p: RestorePhase) => void = () => {}): Promise<RestoreReport> {
  mayCross(link);
  on("restore");
  return b.system === "meshtastic" ? restoreMt(io, id, b, on) : restoreMc(io, id, b, link, on);
}

async function restoreMt(io: RadioIo, id: string, b: RadioBackup, on: (p: RestorePhase) => void): Promise<RestoreReport> {
  const start = await io.read(id);
  const { want, homeless } = restoreTarget(b, start);
  const todo = mtLeft(start, want);
  let st = start;
  const send = async (goal: Plan) => {
    const p = planFor(st, goal);
    if (emptyPlan(p) || !mtLeft(st, goal).length) return;
    st = (await io.write(id, p)).after ?? (await io.read(id));
  };
  // A managed radio refuses every change over the cable, so that switch goes last.
  const locks = want.config.security?.is_managed === true && start.config.security?.is_managed !== true;
  const open = clone(want);
  if (locks) open.config.security.is_managed = false;
  await send(open);
  // Setting the region for the first time makes the radio choose a few values itself; the second pass puts them back.
  await send(open);
  if (locks) await send(want);

  on("verify");
  const end = await io.read(id);
  const left = mtLeft(end, want);
  const leftPaths = new Set(left.map((c) => c.path));
  const key = (s: RadioState) => text(s.config.security?.public_key), priv = (s: RadioState) => text(s.config.security?.private_key);
  const has = key(end) === b.identity.public_key && priv(end) === privateKeyOf(b);
  const identity = !b.identity.held ? "not-held" : !has ? "failed" : key(start) === key(end) && priv(start) === priv(end) ? "same" : "restored";
  return {
    identity, ...(identity === "not-held" ? { identityWhy: b.identity.why } : identity === "failed" ? { identityWhy: "The radio reports a different key than the backup." } : {}),
    restored: areas(todo.filter((c) => !leftPaths.has(c.path))),
    notRestored: [...homeless, ...left.filter((c) => areaOf(c.path) !== "Identity").map((c) => ({ what: leaf(c.path), why: kept(c) }))],
    state: end,
  };
}

/** Values a MeshCore radio reports but never takes. */
const MC_READ_ONLY = ["role", "public.key"];

async function restoreMc(io: RadioIo, id: string, b: RadioBackup, link: KeyLink, on: (p: RestorePhase) => void): Promise<RestoreReport> {
  const was = b.meshcore!;
  let st = await io.mcRead(id);
  if (st.kind !== was.kind) throw new Error(`The backup is of a ${was.kind.replace("_", " ")}, but this radio runs ${st.kind.replace("_", " ")} firmware.`);
  let identity: RestoreReport["identity"] = "not-held", identityWhy = b.identity.why;
  const same = () => st.public_key.toLowerCase() === b.identity.public_key.toLowerCase();
  if (b.identity.held) {
    if (same()) identity = "same";
    else {
      try { st = await io.mcImportKey(id, b.private_key!, b.identity.public_key, link.agreed); identity = "restored"; }
      catch (e) { identity = "failed"; identityWhy = messageOf(e); st = await settled(io, () => io.mcRead(id)); }
    }
  }
  const homeless: { what: string; why: string }[] = [];
  const want: McDraft = draftOfMc(st);
  for (const [k, v] of Object.entries(was.settings)) {
    if (MC_READ_ONLY.includes(k)) continue;
    if (k in st.settings) want.settings[k] = v;
    else homeless.push({ what: labelOf(k), why: NO_SUCH });
  }
  want.channels = st.channels.map((c) => ({ ...(was.channels.find((x) => x.index === c.index) ?? c) }));
  for (const c of was.channels) if (c.name && !st.channels.some((x) => x.index === c.index)) homeless.push({ what: `Channel ${c.index}`, why: "This firmware has fewer channel slots." });
  if (was.kind === "companion") { want.lat = was.lat ?? want.lat; want.lon = was.lon ?? want.lon; want.ble_pin = was.ble_pin ?? want.ble_pin; }

  const todo = mcChanges(st, want);
  let unsaved: string[] = [];
  if (todo.length) {
    try { unsaved = (await io.mcWrite(id, planForMc(st, want))).unsaved ?? []; }
    catch (e) {
      unsaved = unsavedIn(e);
      // One refused value stops a whole write. Send the rest one at a time, so only that value is lost.
      st = await settled(io, () => io.mcRead(id));
      for (const p of singles(planForMc(st, want))) {
        let restarted = true;
        try { const r = await io.mcWrite(id, p); restarted = r.restarted; unsaved.push(...(r.unsaved ?? [])); } catch (e) { unsaved.push(...unsavedIn(e)); /* listed below as not restored */ }
        // Also stops here, with a plain error, if the radio has gone.
        if (restarted) await settled(io, () => io.mcRead(id));
      }
    }
  }
  on("verify");
  const end = await settled(io, () => io.mcRead(id));
  const left = mcChanges(end, want);
  const leftPaths = new Set(left.map((c) => c.path));
  const lost = [...new Set(unsaved.map(labelOf))].filter((p) => !leftPaths.has(p));
  if (identity !== "not-held" && identity !== "failed" && end.public_key.toLowerCase() !== b.identity.public_key.toLowerCase()) { identity = "failed"; identityWhy = "The radio reports a different key than the backup."; }
  const area = (p: string) => p.replace(/^channel (\d+).*$/, "Channel $1").replace(/^./, (c) => c.toUpperCase());
  return {
    identity, ...(identityWhy && (identity === "not-held" || identity === "failed") ? { identityWhy } : {}),
    restored: [...new Set(todo.filter((c) => !leftPaths.has(c.path) && !lost.includes(c.path)).map((c) => area(c.path)))],
    notRestored: [...homeless, ...left.map((c) => ({ what: area(c.path), why: kept(c) })), ...lost.map((p) => ({ what: area(p), why: NOT_SAVED }))],
    state: end,
  };
}

/** One plan per value. The radio settings go last, because the radio restarts to use them. */
function singles(p: McPlan): McPlan[] {
  const one = (x: Partial<McPlan>): McPlan => ({ settings: {}, channels: [], ...x });
  const rank = (k: string) => (k === "fhss" ? 2 : k === "radio" ? 1 : 0);
  return [
    ...p.channels.map((c) => one({ channels: [c] })),
    ...(p.lat != null ? [one({ lat: p.lat, lon: p.lon })] : []),
    ...(p.ble_pin != null ? [one({ ble_pin: p.ble_pin })] : []),
    ...Object.entries(p.settings).sort(([a], [b]) => rank(a) - rank(b)).map(([k, v]) => one({ settings: { [k]: v } })),
  ];
}
