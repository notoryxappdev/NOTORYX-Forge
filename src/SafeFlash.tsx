// Backing up a radio, restoring it, and the guided flash that does both around
// a firmware install. The steps themselves are in guidedFlash.ts and backup.ts.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, onFlash, pickBackupOpen, pickBackupSave } from "./api";
import { messageOf, notInBackup, openBackup, restoreBackup, saveBackup, takeBackup, type RadioBackup, type RestoreReport, type System } from "./backup";
import { KEY_LOSS, SAFE_LINK } from "./keyGuard";
import type { McState } from "./mc";
import { canErase, detect, flashAgain, newJob, run, setPendingRestore, STEPS, type FlashIo, type Job, type Pending, type Step } from "./guidedFlash";
import { passphraseProblem } from "./share";
import { BUTTONS_ASK } from "./tips";
import type { EspProgress, RadioState } from "./types";
import type { UpdateItem } from "./Update";
import type { OpenRadio } from "./Views";

const io: FlashIo = { ...api, wait: (ms) => new Promise((r) => setTimeout(r, ms)) };
const sysName = (s: System) => (s === "meshtastic" ? "Meshtastic" : "MeshCore");
type AnyState = RadioState | McState;

function Sheet({ id, title, busy, onClose, children }: { id: string; title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus(); }, []);
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby={id} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); if (!busy) onClose(); } }}>
      <div className="modal" ref={box} tabIndex={-1} style={{ width: "min(640px, 100%)", outline: "none" }}>
        <h2 id={id}>{title}</h2>
        {children}
      </div>
    </div>
  );
}

/** A new passphrase, typed twice. */
function usePassphrase() {
  const [pass, setPass] = useState(""), [again, setAgain] = useState("");
  const problem = !pass ? null : passphraseProblem(pass) ?? (again && pass !== again ? "The two passphrases don't match." : null);
  const ready = !!pass && !problem && pass === again;
  const fields = (off: boolean) => (
    <div style={{ marginTop: 12 }}>
      <div className="kitrow">
        <label style={{ flex: 1 }}>Passphrase for the backup<input type="password" value={pass} onChange={(e) => setPass(e.target.value)} disabled={off} autoComplete="new-password" /></label>
        <label style={{ flex: 1 }}>Type it again<input type="password" value={again} onChange={(e) => setAgain(e.target.value)} disabled={off} autoComplete="new-password" /></label>
      </div>
      <p className={problem ? "bad" : "sub"} role={problem ? "alert" : undefined} style={{ margin: "6px 0 0", ...(problem ? { color: "var(--bad)" } : {}) }}>{problem ?? "The file holds this radio's keys, so it's always locked. Forge can't recover a lost passphrase."}</p>
    </div>
  );
  return { pass, ready, fields };
}

/**
 * Shown before anything that erases or replaces a radio's identity. Going on
 * needs a checked backup, or the tick.
 */
export function KeyLossGuard({ why, savedTo, onBackup, cantBackup, ok, setOk, disabled }: {
  why: string; savedTo?: string; onBackup?: () => void; cantBackup?: string; ok: boolean; setOk: (v: boolean) => void; disabled?: boolean;
}) {
  return (
    <div className="banner" role="group" aria-label="Before you go on" style={{ marginTop: 12 }}>
      <b>{why}</b>
      <div style={{ marginTop: 4 }}>{KEY_LOSS}</div>
      {savedTo ? <div style={{ marginTop: 8 }}>✓ Backed up and checked: <span className="mono" style={{ overflowWrap: "anywhere" }}>{savedTo}</span></div> : <>
        {onBackup && <div style={{ marginTop: 8 }}><button className="btn small hot" onClick={onBackup} disabled={disabled}>Back up this radio first…</button></div>}
        {cantBackup && <div style={{ marginTop: 8 }}>{cantBackup}</div>}
        <label className="tick" style={{ marginTop: 10, alignItems: "flex-start", color: "inherit" }}>
          <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} disabled={disabled} />
          Go on without a backup of its identity. I understand it can't be brought back.
        </label>
      </>}
    </div>
  );
}

/** The tick for sending keys over a link others could read. */
function OpenLinkGuard({ risk, ok, setOk, disabled }: { risk: string; ok: boolean; setOk: (v: boolean) => void; disabled: boolean }) {
  return (
    <div className="banner" role="group" aria-label="This connection isn't private" style={{ marginTop: 10 }}>
      <b>This connection isn't private.</b>
      <div style={{ marginTop: 4 }}>{risk}</div>
      <label className="tick" style={{ marginTop: 8, alignItems: "flex-start", color: "inherit" }}><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} disabled={disabled} />I understand. Send the keys over this connection anyway.</label>
    </div>
  );
}

const Contents = ({ b }: { b: RadioBackup }) => (
  <div className="kv">
    <span>Radio</span><span>{b.name} · {b.node_id}</span>
    <span>Firmware</span><span>{sysName(b.system)} {b.firmware || "unknown"}</span>
    <span>Board</span><span>{b.hardware || "unknown"}</span>
    <span>Identity (keys)</span><span>{b.identity.held ? "✓ can be backed up" : "✕ can't be backed up"}</span>
  </div>
);

function NotHeld({ b, title }: { b: RadioBackup; title: string }) {
  return <details style={{ marginTop: 10 }}><summary className="sub">{title}</summary><ul className="sub" style={{ margin: "6px 0 0", paddingLeft: 18 }}>{notInBackup(b).map((x) => <li key={x}>{x}</li>)}</ul></details>;
}

/** Back up one radio. Give the id of an open one, or a port to open for the backup and close again. */
export function BackupSheet({ system, id, port, risk: riskNow, onDone, onClose }: { system: System; id?: string; port?: string; risk?: string | null; onDone?: (path: string, identityHeld: boolean) => void; onClose: () => void }) {
  const [b, setB] = useState<RadioBackup | null>(null);
  const [risk] = useState(riskNow ?? null);
  const [sendOk, setSendOk] = useState(false);
  const [busy, setBusy] = useState(risk ? "" : "Reading the radio…");
  const [error, setError] = useState("");
  const [path, setPath] = useState("");
  const pw = usePassphrase();
  const open = useRef<{ system: System; id: string } | null>(id ? { system, id } : null);

  const look = async () => {
    setBusy("Reading the radio…"); setError("");
    try {
      if (!open.current) {
        // Nobody has said what the board runs: try the chosen system, then the other.
        const tryOpen = async (s: System) => { const t = { kind: "serial" as const, port: port! }; open.current = { system: s, id: (s === "meshtastic" ? await api.connect(t) : await api.mcConnect(t)).id }; };
        const other = system === "meshtastic" ? "meshcore" : "meshtastic";
        try { await tryOpen(system); } catch (e) { try { await tryOpen(other); } catch { throw e; } }
      }
      setB(await takeBackup(io, open.current!.id, open.current!.system, { risk, agreed: sendOk }));
    } catch (e) { setError(messageOf(e)); } finally { setBusy(""); }
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; // Development builds mount twice; open the radio once.
    started.current = true;
    if (!risk) look();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /** Let go of a radio this sheet opened itself. */
  const release = async () => { if (!id && open.current) { const o = open.current; open.current = null; await (o.system === "meshtastic" ? api.disconnect(o.id) : api.mcDisconnect(o.id)).catch(() => {}); } };
  const close = async () => { await release(); onClose(); };
  const save = async () => {
    const to = await pickBackupSave(b!.name);
    if (!to) return;
    setBusy("Saving, then reading the file back…"); setError("");
    try { await saveBackup(io, to, b!, pw.pass); await release(); setPath(to); onDone?.(to, b!.identity.held); }
    catch (e) { setError(messageOf(e)); } finally { setBusy(""); }
  };
  return (
    <Sheet id="bk-h" title={path ? "Backup saved and checked" : "Back up this radio"} busy={!!busy} onClose={close}>
      <p className="sub" style={{ margin: "0 0 8px" }}>{path ? "Forge opened the saved file again and it matches the radio. Keep the file and its passphrase somewhere safe." : "Saves the radio's identity, name, channels and every setting Forge can read to one locked file on this computer."}</p>
      {path && <p className="mono" style={{ overflowWrap: "anywhere" }}>{path}</p>}
      {risk && !b && <OpenLinkGuard risk={risk} ok={sendOk} setOk={setSendOk} disabled={!!busy} />}
      {b && <Contents b={b} />}
      {b && !b.identity.held && <div className="banner" style={{ marginTop: 10 }}>{b.identity.why} The backup will hold its settings only: if the radio is erased, it gets a new identity. {KEY_LOSS}</div>}
      {b && <NotHeld b={b} title="What the backup can't hold" />}
      {b && !path && pw.fields(!!busy)}
      {busy && <p className="sub" role="status" style={{ marginTop: 12 }}>{busy}</p>}
      {error && <div className="errbox" role="alert" style={{ marginTop: 12 }}>{error}</div>}
      <div className="row">
        <button className="btn" onClick={close} disabled={!!busy}>{path ? "Close" : "Cancel"}</button>
        {!b && !busy && <button className="btn hot" onClick={look} disabled={!!risk && !sendOk}>{risk && !error ? "Read the radio" : "Try again"}</button>}
        {b && !path && <button className="btn hot" onClick={save} disabled={!!busy || !pw.ready}>Choose where to save…</button>}
      </div>
    </Sheet>
  );
}

const IDENTITY: Record<RestoreReport["identity"], string> = {
  same: "✓ The radio kept its identity. Direct messages keep working.",
  restored: "✓ Identity restored. Direct messages keep working for people who already have this radio's key.",
  "not-held": "✕ Identity not restored: it couldn't be backed up.",
  failed: "✕ Identity not restored.",
};

function Report({ r, gone }: { r: RestoreReport; gone: string[] }) {
  const good = r.identity === "same" || r.identity === "restored";
  return (
    <div style={{ marginTop: 10 }}>
      <div className={good ? "banner ok" : "banner"}>{IDENTITY[r.identity]}{!good && <> {r.identityWhy} {r.identity === "failed" ? "The backup still has it: try Restore from backup again." : KEY_LOSS}</>}</div>
      <div className="lbl" style={{ marginTop: 12 }}>Restored and read back</div>
      <p className="sub" style={{ margin: "4px 0 0" }}>{r.restored.length ? `${r.restored.join(", ")}.` : r.notRestored.length ? "Nothing else needed restoring." : "Every setting in the backup was already on the radio."}</p>
      {r.notRestored.length > 0 && <>
        <div className="lbl" style={{ marginTop: 12 }}>Not restored</div>
        <ul className="sub" style={{ margin: "4px 0 0", paddingLeft: 18 }}>{r.notRestored.map((x) => <li key={x.what}><b>{x.what}.</b> {x.why}</li>)}</ul>
      </>}
      {gone.length > 0 && <>
        <div className="lbl" style={{ marginTop: 12 }}>Erased, and not in any backup</div>
        <ul className="sub" style={{ margin: "4px 0 0", paddingLeft: 18 }}>{gone.map((x) => <li key={x}>{x}</li>)}</ul>
      </>}
    </div>
  );
}

/** Put a backup file onto an open radio. */
export function RestoreSheet({ radios, pending, onRunning, onRestored, onClose }: { radios: OpenRadio[]; pending?: Pending | null; onRunning: (on: boolean) => void; onRestored: (system: System, id: string, st: AnyState) => void; onClose: () => void }) {
  const [path, setPath] = useState(pending?.path ?? "");
  const [pass, setPass] = useState("");
  const [b, setB] = useState<RadioBackup | null>(null);
  const [to, setTo] = useState("");
  const [now, setNow] = useState<RadioBackup | null>(null);
  const [ok, setOk] = useState(false);
  const [sendOk, setSendOk] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [report, setReport] = useState<RestoreReport | null>(null);
  const riskOf = (id: string) => radios.find((r) => r.system === b?.system && r.id === id)?.keyRisk ?? null;
  const risk = riskOf(to);
  const fits = b ? radios.filter((r) => r.system === b.system && !r.id.includes(" via ")) : [];

  const unlock = async () => {
    setBusy("Opening the backup…"); setError("");
    try {
      const x = await openBackup(io, path, pass);
      setB(x); setPass("");
      const same = radios.find((r) => r.system === x.system && r.nodeId === x.node_id && !r.id.includes(" via "));
      if (same) await choose(same.id, x, same.keyRisk ?? null);
    } catch (e) { setError(messageOf(e)); } finally { setBusy(""); }
  };
  // Reading the radio already moves its keys, so on an open link that waits for the tick.
  const choose = async (id: string, x = b!, risky = riskOf(id), agreed = false) => {
    setTo(id); setNow(null); setOk(false); setSendOk(agreed); setError("");
    if (!id || (risky && !agreed)) return;
    setBusy("Reading the radio…");
    try { setNow(await takeBackup(io, id, x.system, risky ? { risk: risky, agreed } : SAFE_LINK)); } catch (e) { setError(messageOf(e)); } finally { setBusy(""); }
  };
  const replaces = !!b && !!now && b.identity.held && now.identity.public_key.toLowerCase() !== b.identity.public_key.toLowerCase();
  const go = async () => {
    setBusy("Restoring…"); setError(""); onRunning(true);
    try {
      const r = await restoreBackup(io, to, b!, { risk, agreed: sendOk }, (p) => setBusy(p === "verify" ? "Reading the radio back and comparing…" : "Writing the identity and settings. The radio may restart…"));
      setReport(r); onRestored(b!.system, to, r.state);
      if (r.identity !== "failed" && pending?.path === path) setPendingRestore(null);
    } catch (e) { setError(messageOf(e)); } finally { setBusy(""); onRunning(false); }
  };
  return (
    <Sheet id="rs-h" title={report ? "Restore finished" : "Restore from backup"} busy={!!busy} onClose={onClose}>
      {!b && <>
        <p className="sub" style={{ margin: "0 0 8px" }}>Puts a radio's identity and settings back from a backup file, then reads the radio to check.</p>
        <div className="row" style={{ justifyContent: "flex-start" }}>
          <button className="btn" onClick={async () => { const p = await pickBackupOpen(); if (p) { setPath(p); setError(""); } }} disabled={!!busy}>Choose a backup…</button>
          <span className="mono sub" style={{ overflowWrap: "anywhere", flex: 1 }}>{path || "No file chosen"}</span>
        </div>
        <form className="kitrow" onSubmit={(e) => { e.preventDefault(); if (path && pass && !busy) unlock(); }}>
          <label style={{ flex: 1 }}>Passphrase<input type="password" value={pass} onChange={(e) => setPass(e.target.value)} disabled={!!busy} autoComplete="off" /></label>
          <button className="btn hot" disabled={!path || !pass || !!busy}>Open</button>
        </form>
      </>}
      {b && !report && <>
        <div className="kv">
          <span>Backup of</span><span>{b.name} · {b.node_id}</span>
          <span>Made</span><span>{new Date(b.made).toLocaleString()}</span>
          <span>Identity (keys)</span><span>{b.identity.held ? "✓ in this backup" : "✕ not in this backup"}</span>
        </div>
        {fits.length === 0 ? <div className="banner" style={{ marginTop: 10 }}>No {sysName(b.system)} radio is open. Close this, open the radio on the Radios tab, then choose Restore from backup again.</div> : (
          <div className="kitrow"><label style={{ flex: 1 }}>Restore onto
            <select value={to} onChange={(e) => choose(e.target.value)} disabled={!!busy}>
              <option value="">Choose an open radio…</option>
              {fits.map((r) => <option key={r.id} value={r.id}>{r.name} · {r.nodeId}</option>)}
            </select></label></div>
        )}
        {risk && <OpenLinkGuard risk={risk} ok={sendOk} setOk={(v) => choose(to, b, risk, v)} disabled={!!busy} />}
        {replaces && <div className="banner" style={{ marginTop: 10 }}>
          <b>{now!.name} takes on the identity of {b.name}.</b>
          <div style={{ marginTop: 4 }}>The identity it has now is replaced. {KEY_LOSS} If it was just erased or is a replacement, nobody is relying on that key yet. Two radios must never use the same identity at once.</div>
          <label className="tick" style={{ marginTop: 8, alignItems: "flex-start", color: "inherit" }}><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} disabled={!!busy} />This is the same board, or it replaces one that won't be used again.</label>
        </div>}
      </>}
      {report && <Report r={report} gone={[]} />}
      {busy && <p className="sub" role="status" style={{ marginTop: 12 }}>{busy}</p>}
      {error && <div className="errbox" role="alert" style={{ marginTop: 12 }}>{error}</div>}
      <div className="row">
        <button className="btn" onClick={onClose} disabled={!!busy}>{report ? "Close" : "Cancel"}</button>
        {b && !report && <button className="btn hot" onClick={go} disabled={!!busy || !now || (!!risk && !sendOk) || (replaces && !ok)}>{error && now ? "Try again" : "Restore and check"}</button>}
      </div>
    </Sheet>
  );
}

/** Detect, back up, flash, check, restore, verify: one radio, one button. */
export function SafeFlashSheet({ item, edits, onRunning, onClosed, onReopened, onRestoreFile, onClose }: {
  item: UpdateItem; edits: number;
  onRunning: (on: boolean) => void;
  onClosed: () => void;
  onReopened: (id: string, st: AnyState) => void;
  onRestoreFile: () => void;
  onClose: () => void;
}) {
  const job = useRef<Job>(newJob({ id: item.id, port: item.id, system: item.system, match: item.match, packRoot: item.match.packRoot }));
  const [, draw] = useState(0);
  const [phase, setPhase] = useState<"look" | "ready" | "run" | "failed" | "done">("look");
  const [step, setStep] = useState<Step>("detect");
  const [ask, setAsk] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [prog, setProg] = useState<EspProgress | null>(null);
  const [agreed, setAgreed] = useState(false);
  const pw = usePassphrase();
  const j = job.current, b = j.backup;
  useEffect(() => onFlash(setProg), []);

  const look = async () => {
    setPhase("look"); setError("");
    try { await detect(io, job.current); setPhase("ready"); } catch (e) { setError(messageOf(e)); setPhase("failed"); }
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; // Development builds mount twice; open the radio once.
    started.current = true;
    look();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const go = async (anyVersion = false) => {
    setPhase("run"); setError(""); setProg(null); onRunning(true);
    try {
      const r = await run(io, j, {
        pass: pw.pass, withoutIdentity: agreed, anyVersion, onAsk: setAsk, onClosed,
        onStep: (s) => {
          setStep(s);
          if (s === "flash") setPendingRestore({ path: j.path!, name: j.backup!.name, system: j.system, at: new Date().toISOString() });
        },
        onReopened: (st) => onReopened(j.id, st),
      });
      if (r.identity !== "failed") setPendingRestore(null);
      setPhase("done");
    } catch (e) { setError(messageOf(e)); setPhase("failed"); } finally { onRunning(false); }
  };
  const start = async () => {
    const to = await pickBackupSave(b!.name);
    if (!to) return;
    j.path = to;
    go();
  };
  const reflash = async () => { onRunning(true); await flashAgain(io, j, onClosed).catch(() => {}); go(); };
  const setMode = (m: Job["mode"]) => { j.mode = m; setAgreed(false); draw((n) => n + 1); };

  const full = j.mode === "full";
  const at = STEPS.findIndex((s) => s.id === (phase === "failed" && j.at !== "done" ? j.at : step));
  const pct = prog?.stage === "writing" && prog.total ? Math.round((prog.done / prog.total) * 100) : null;
  const needsButtons = step === "flash" && prog?.stage === "buttons";
  const running = phase === "run" || phase === "look";
  const title = phase === "done" ? "Done. Here's how it went" : phase === "failed" ? (j.touched ? "Stopped part-way" : "Stopped. Nothing was changed") : `Back up, install and restore ${item.name}`;

  return (
    <Sheet id="sf-h" title={title} busy={running} onClose={onClose}>
      {phase === "look" && <p className="sub" role="status">Reading the radio…</p>}

      {phase === "ready" && b && <>
        <p className="sub" style={{ margin: "0 0 8px" }}>Forge saves this radio to a locked file and checks it, installs the firmware, puts everything back, then reads the radio to compare. Nothing is installed unless the backup checks out.</p>
        <Contents b={b} />
        <div className="kv" style={{ marginTop: 5 }}><span>Installing</span><span>{j.match.available} · {j.match.target.name ?? j.match.target.board}</span></div>
        {j.match.status === "custom" && <p className="bad" style={{ margin: "8px 0 0" }}>This radio runs custom firmware ({j.match.installed}). Installing the official {j.match.available} replaces it, and anything it adds stops working. Forge can't put the custom firmware back.</p>}
        <div className="espmodes" style={{ marginTop: 12 }}>
          <label className={`espport${full ? "" : " on"}`}><input type="radio" name="sf-mode" checked={!full} onChange={() => setMode("update")} />
            <span><b>Update</b><br /><span className="sub">Writes only the app. The radio keeps its settings and keys; the backup is there in case something goes wrong.</span></span></label>
          {canErase(j.match) && <label className={`espport${full ? " on" : ""}`}><input type="radio" name="sf-mode" checked={full} onChange={() => setMode("full")} />
            <span><b>Full install</b><br /><span className="sub">Erases the whole chip, then restores the radio from the backup. For a radio that misbehaves after updates.</span></span></label>}
        </div>
        {!b.identity.held && <div className="banner" style={{ marginTop: 12 }}>
          <b>This radio's identity can't be backed up.</b> {b.identity.why} {full ? `A full install gives it a new one. ${KEY_LOSS}` : "An update normally leaves it alone, but if it's lost Forge can't bring it back."}
          <label className="tick" style={{ marginTop: 8, alignItems: "flex-start", color: "inherit" }}><input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />Go on without a backup of its identity.</label>
        </div>}
        {full && <NotHeld b={b} title="What a full install loses for good" />}
        {edits > 0 && <p className="sub" style={{ marginTop: 10 }}>{edits} change{edits === 1 ? "" : "s"} you haven't written to this radio will be dropped.</p>}
        {pw.fields(false)}
      </>}

      {(phase === "run" || (phase === "failed" && b)) && (
        <ol style={{ listStyle: "none", margin: "12px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
          {STEPS.map((s, i) => (
            <li key={s.id} className={`check${phase === "failed" && i === at ? " bad" : ""}`} aria-current={i === at ? "step" : undefined} style={{ fontSize: 13, opacity: i > at ? 0.6 : 1 }}>
              <i>{i < at ? "✓" : i > at ? "○" : phase === "failed" ? "!" : "●"}</i>
              <span>{s.label}{phase === "run" && i === at && s.id === "flash" && pct !== null ? ` · ${pct}%` : ""}</span>
            </li>
          ))}
        </ol>
      )}
      {phase === "run" && <p className="sub" role="status" style={{ marginTop: 10 }}>{(ask || needsButtons) ? <b style={{ color: "var(--heat)" }}>{ask || BUTTONS_ASK}</b> : step === "check" ? "Waiting for the radio to restart. This can take a minute or two." : "Keep the radio plugged in."}</p>}

      {error && <div className="errbox" role="alert" style={{ marginTop: 12 }}>{error}</div>}
      {phase === "failed" && j.touched && <div className="banner" style={{ marginTop: 12 }}>The radio's backup is safe at <span className="mono" style={{ overflowWrap: "anywhere" }}>{j.path}</span>. Try again from here, or open the radio later and choose Restore from backup.</div>}
      {phase === "done" && j.report && <>
        <p className="sub" style={{ margin: "4px 0 0" }}>{item.name} runs {j.wrongVersion ? "a different version than expected" : j.match.available}. {j.match.how === "esp" ? "What was written was checked on the chip." : "The version it reports was checked; this kind of board can't be read back directly."}</p>
        <Report r={j.report} gone={full ? notInBackup(b!) : []} />
        <p className="sub" style={{ marginTop: 12 }}>Backup kept at <span className="mono" style={{ overflowWrap: "anywhere" }}>{j.path}</span>.</p>
      </>}

      <div className="row">
        <button className="btn" onClick={onClose} disabled={running}>{phase === "ready" || (phase === "failed" && !j.touched) ? "Cancel" : "Close"}</button>
        {phase === "ready" && <button className="btn hot" onClick={start} disabled={!pw.ready || (!b!.identity.held && !agreed)}>{full ? "Back up, erase, install and restore…" : "Back up, update and check…"}</button>}
        {phase === "failed" && !b && <button className="btn hot" onClick={look}>Try again</button>}
        {phase === "failed" && b && <>
          {j.touched && <button className="btn" onClick={onRestoreFile}>Restore from backup…</button>}
          {j.wrongVersion && <button className="btn" onClick={() => go(true)}>Restore anyway</button>}
          {j.at === "check" && <button className="btn" onClick={reflash}>Install again</button>}
          <button className="btn hot" onClick={() => go()}>Try again</button>
        </>}
      </div>
    </Sheet>
  );
}
