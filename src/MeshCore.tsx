// MeshCore workspace: open radios, edit settings, review and write, team kits.
import { ConnectTips, RegionNote } from "./TipViews";
import { isConnectTrouble, REGION_NOTE } from "./tips";
import { useMemo, useState, type ReactNode } from "react";
import {
  FHSS_MODES, FHSS_PRESETS, FHSS_US50, cycleSeconds, fhssText, hopKeyOk, maxBytesInSlot, newHopKey, parseFhss, planAdvisories, planProblem, planText, spacingHz,
  thousandths, trimThousandths, type Fhss, type FhssMode, type FhssPlan,
} from "./fhss";
import { api } from "./api";
import { KitFileButtons } from "./KitFile";
import { Commands } from "./CommandsPage";
import { MAX_SAID, notRun, type Said } from "./commands";
import { ChangeList } from "./ChangeList";
import { rememberPortName } from "./Views";
import { kitCantHop, kitWriteOrder,
  BANDWIDTHS, EMPTY_KEY, LIMITS, PRESETS, PUBLIC_KEY, checkMc, checkMcKit, draftOfMc, fieldsFor, joinRadio, labelOf, mcChanges, mcKitDraft,
  mcMemberName, newMcKey, newMcKit, parseMcKit, planForMc, sameValue, splitRadio,
  unsavedNote, type McContact, type McDraft, type McField, type McKit, type McState, type McWriteResult,
} from "./mc";
import { bytes } from "./model";
import type { Change, Target } from "./types";

export interface McRadio { id: string; read: McState; draft: McDraft }

const kindLabel = (k: string) => ({ companion: "Companion", repeater: "Repeater", room_server: "Room server", sensor: "Sensor" } as Record<string, string>)[k] ?? k;

/** What was typed to a radio on the Commands page. */
export interface Talk { said: Said[]; waiting: boolean; stale: boolean }

/** All MeshCore state for the app, in one place. */
export function useMeshCore() {
  const [radios, setRadios] = useState<McRadio[]>([]);
  const [cur, setCur] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [kit, setKit] = useState<McKit>(newMcKit);
  const [nums, setNums] = useState<Record<string, number>>({});
  const [talk, setTalk] = useState<Record<string, Talk>>({});
  const radio = radios.find((r) => r.id === cur);
  const chat = (id: string, fn: (t: Talk) => Talk) => setTalk((all) => ({ ...all, [id]: fn(all[id] ?? { said: [], waiting: false, stale: false }) }));
  /** Send a typed command and keep it with its reply. `changes`: it may have changed the radio's settings. */
  const runCommand = async (id: string, command: string, sure: boolean, changes: boolean) => {
    chat(id, (t) => ({ ...t, waiting: true }));
    const done = (s: Partial<Said>, stale: boolean) => chat(id, (t) => ({
      waiting: false, stale: t.stale || stale,
      said: [...t.said, { n: (t.said[t.said.length - 1]?.n ?? 0) + 1, at: new Date().toLocaleTimeString([], { hour12: false }), command, ...s }].slice(-MAX_SAID),
    }));
    try { const reply = await api.mcCommand(id, command, sure); done({ reply }, reply.status === "disconnected" || (changes && !notRun(reply))); }
    catch (e) { done({ error: String(e) }, false); }
  };
  const fresh = (id: string) => setTalk((all) => (all[id]?.stale ? { ...all, [id]: { ...all[id], stale: false } } : all));

  const put = (id: string, st: McState) => setRadios((rs) => [...rs.filter((r) => r.id !== id), { id, read: st, draft: draftOfMc(st) }]);
  const connect = async (t: Target): Promise<boolean> => {
    setBusy(true); setError("");
    try {
      const { id, state } = await api.mcConnect(t);
      if (t.kind === "serial") rememberPortName(t.port, state.settings.name || state.node_id);
      put(id, state); setCur(id);
      return true;
    } catch (e) { setError(String(e)); return false; } finally { setBusy(false); }
  };
  const openAll = async (skip: string[]) => {
    setBusy(true); setError("");
    const problems: string[] = [];
    try {
      for (const p of (await api.listPorts()).filter((x) => x.likely_radio && !radios.some((r) => r.id === x.port) && !skip.includes(x.port))) {
        try {
          const { id, state } = await api.mcConnect({ kind: "serial", port: p.port });
          rememberPortName(p.port, state.settings.name || state.node_id);
          put(id, state); setCur((c) => c || id);
        } catch (e) { problems.push(String(e)); }
      }
    } finally { setBusy(false); if (problems.length) setError(problems.join("\n")); }
  };
  const edit = (fn: (d: McDraft) => void) => setRadios((rs) => rs.map((r) => {
    if (r.id !== cur) return r;
    const d: McDraft = { ...r.draft, settings: { ...r.draft.settings }, channels: r.draft.channels.map((c) => ({ ...c })) };
    fn(d);
    return { ...r, draft: d };
  }));
  /** Set the hopping key straight away. Only the key's state changes here, so unsaved edits stay. */
  const setHopKey = async (id: string, key: string) => {
    const st = await api.mcSetHopKey(id, key);
    setRadios((rs) => rs.map((r) => (r.id === id ? { ...r, read: { ...r.read, hop_key: st.hop_key } } : r)));
  };
  const discard = () => setRadios((rs) => rs.map((r) => (r.id === cur ? { ...r, draft: draftOfMc(r.read) } : r)));
  const readAgain = async () => {
    if (!radio) return;
    setBusy(true);
    try { const st = await api.mcRead(radio.id); setRadios((rs) => rs.map((r) => (r.id === radio.id ? { id: r.id, read: st, draft: draftOfMc(st) } : r))); fresh(radio.id); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const close = async (id: string) => {
    await api.mcDisconnect(id).catch(() => {});
    // Radios read over the mesh go with the companion that reached them.
    const gone = (r: McRadio) => r.id === id || r.id.endsWith(` via ${id}`);
    setRadios((rs) => rs.filter((r) => !gone(r)));
    setTalk((all) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== id && !k.endsWith(` via ${id}`))));
    if (id === cur || cur.endsWith(` via ${id}`)) setCur("");
  };
  /** A repeater or room server read over the mesh: open it and show it. */
  const openRemote = (id: string, st: McState) => { put(id, st); setCur(id); };
  const written = (id: string, after: McState) => { setRadios((rs) => rs.map((r) => (r.id === id ? { id, read: after, draft: draftOfMc(after) } : r))); fresh(id); };
  /** Forget a radio Forge already let go of (a firmware update closes it). */
  const drop = (id: string) => { setRadios((rs) => rs.filter((r) => r.id !== id)); setCur((c) => (c === id ? "" : c)); };
  /** Add a radio opened elsewhere (after an update, or by Open every radio). */
  const adopt = (id: string, st: McState) => { put(id, st); setCur((c) => c || id); };
  /** Replace a radio's draft (a restored snapshot or a copy from another radio). */
  const setDraft = (id: string, draft: McDraft) => setRadios((rs) => rs.map((r) => (r.id === id ? { ...r, draft } : r)));
  return { radios, cur, setCur, radio, busy, error, setError, connect, openAll, edit, discard, setHopKey, readAgain, close, written, drop, adopt, setDraft, kit, setKit, nums, setNums, openRemote, talk, runCommand };
}
export type MeshCoreApi = ReturnType<typeof useMeshCore>;

// ---------- Editor ----------

type Group = "identity" | "radio" | "channels" | "timing" | "repeater" | "security" | "advanced" | "commands";
const GROUPS: { id: Group; title: string; companion: boolean; cli: boolean }[] = [
  { id: "identity", title: "Name and place", companion: true, cli: true },
  { id: "radio", title: "Radio", companion: true, cli: true },
  { id: "channels", title: "Channels", companion: true, cli: false },
  { id: "repeater", title: "Repeating and adverts", companion: false, cli: true },
  { id: "security", title: "Passwords and PIN", companion: true, cli: true },
  { id: "timing", title: "Timing", companion: true, cli: true },
  { id: "advanced", title: "Advanced", companion: true, cli: true },
  { id: "commands", title: "Commands", companion: true, cli: true },
];

export function McProgram({ mc, firmware }: { mc: MeshCoreApi; firmware?: ReactNode }) {
  const [group, setGroup] = useState<Group>("identity");
  const r = mc.radio!;
  const companion = r.read.kind === "companion";
  const pending = useMemo(() => mcChanges(r.read, r.draft), [r]);
  const problems = useMemo(() => checkMc(r.read, r.draft), [r]);
  const groups = GROUPS.filter((g) => (companion ? g.companion : g.cli));
  const fields = fieldsFor(r.read);
  const dirtyGroup = (g: Group) => pending.some((c) =>
    g === "channels" ? c.path.startsWith("channel") :
    g === "radio" ? c.path === labelOf("radio") || c.path === labelOf("fhss") || fields.some((f) => f.group === "radio" && labelOf(f.key) === c.path) :
    g === "security" ? ["Bluetooth PIN", "admin password", labelOf("guest.password")].includes(c.path) :
    g === "identity" ? c.path === "location" || fields.some((f) => f.group === "identity" && labelOf(f.key) === c.path) :
    fields.some((f) => f.group === g && labelOf(f.key) === c.path));
  return (
    <div className="main">
      <aside className="bench">
        <div className="card">
          <div className="lbl">On the bench · MeshCore</div>
          <div style={{ fontFamily: "var(--f-head)", fontSize: 17, fontWeight: 600, marginTop: 6 }}>{r.read.settings.name || r.read.node_id}</div>
          <div className="kv">
            <span>Kind</span><span>{kindLabel(r.read.kind)}</span>
            <span>Node</span><span>{r.read.node_id}</span>
            {r.read.via && <><span>Reached</span><span title="Read and written over the mesh">over the mesh via {r.read.via}</span></>}
            <span>Firmware</span><span>{r.read.firmware || "—"}</span>
            <span>Board</span><span>{r.read.board || "—"}</span>
            <span>Radio</span><span>{(() => { const x = splitRadio(r.read.settings.radio); return x.freq ? `${x.freq} MHz · ${x.bw} kHz · SF${x.sf} · CR${x.cr}` : "—"; })()}</span>
            {companion && <><span>Channels</span><span>{r.read.channels.filter((c) => c.name || c.secret !== EMPTY_KEY).length} of {r.read.max_channels}</span></>}
          </div>
          {firmware}
          <div className="row"><button className="btn small" onClick={() => mc.close(r.id)}>Close radio</button></div>
        </div>
        {companion && <McRemoteCard via={r.id} name={r.read.settings.name || r.read.node_id} onOpened={mc.openRemote} />}
        <nav className="tree" aria-label="Settings">
          <div className="lbl">Settings</div>
          {groups.map((g) => (
            <button key={g.id} className={`node${g.id === group ? " on" : ""}`} onClick={() => setGroup(g.id)}>
              <span>{g.title}</span>{dirtyGroup(g.id) && <span className="dot" aria-label="changed" />}
            </button>
          ))}
        </nav>
      </aside>
      <main className="editor">
        {group === "radio" && <RadioGroup r={r} mc={mc} />}
        {group === "channels" && <McChannels r={r} mc={mc} />}
        {group === "security" && <Security r={r} mc={mc} />}
        {group === "commands" && <Commands key={r.id} r={r} mc={mc} />}
        {group === "identity" && <>
          <h1>Name and place</h1>
          <div className="fields">
            {fields.filter((f) => f.group === "identity").map((f) => <McFieldBox key={f.key} f={f} r={r} mc={mc} />)}
            {companion && <LatLon r={r} mc={mc} />}
          </div>
        </>}
        {(["timing", "repeater", "advanced"] as Group[]).includes(group) && <>
          <h1>{GROUPS.find((g) => g.id === group)!.title}</h1>
          <div className="fields">{fields.filter((f) => f.group === group).map((f) => <McFieldBox key={f.key} f={f} r={r} mc={mc} />)}</div>
          {fields.filter((f) => f.group === group).length === 0 && <p className="empty">This radio has no settings here.</p>}
        </>}
      </main>
      <aside className="tray">
        <div className="lbl">Changes waiting</div>
        <ChangeList changes={pending} />
        <div className="card" style={{ background: "var(--ink)" }}>
          <div className="lbl">Checks</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
            {problems.length ? problems.map((p) => <div key={p} className="check bad"><i>!</i>{p}</div>)
              : <div className="check"><i>✓</i>Every value within the radio's limits</div>}
            <div className="check"><i>✓</i>The radio's own private key is left alone; it's only read for a backup you ask for</div>
            <div className="check"><i>✓</i>Read back after writing{pending.some((c) => c.path === labelOf("radio")) ? "; the radio restarts so new radio settings take effect" : ""}</div>
          </div>
        </div>
      </aside>
    </div>
  );
}

function McFieldBox({ f, r, mc }: { f: McField; r: McRadio; mc: MeshCoreApi }) {
  const [shown, setShown] = useState(false);
  const v = r.draft.settings[f.key] ?? "";
  const was = r.read.settings[f.key] ?? "";
  const changed = !sameValue(v, was);
  const set = (x: string) => mc.edit((d) => { d.settings[f.key] = x; });
  const id = `mc-${f.key}`;
  const max = f.key === "tx" && r.read.max_tx ? r.read.max_tx : f.max;
  let input;
  if (f.readOnly) input = <input id={id} type="text" value={v} readOnly />;
  else if (f.kind === "onoff") input = <button id={id} className="sw" role="switch" aria-checked={v.toLowerCase() === "on"} aria-labelledby={`${id}-l`} onClick={() => set(v.toLowerCase() === "on" ? "off" : "on")} />;
  else if (f.kind === "choice") input = <select id={id} value={v} onChange={(e) => set(e.target.value)}>{f.choices!.map(([val, label]) => <option key={val} value={val}>{label}</option>)}{!f.choices!.some(([x]) => x === v) && <option value={v}>{v}</option>}</select>;
  else if (f.secret) input = <div className="keyrow"><input id={id} type={shown ? "text" : "password"} value={v} onChange={(e) => set(e.target.value)} autoComplete="off" /><button className="btn small" onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button></div>;
  else if (f.kind === "int" || f.kind === "float") input = <div className="unit"><input id={id} type="number" value={v} min={f.min} max={max} step={f.kind === "int" ? 1 : "any"} onChange={(e) => set(e.target.value)} />{f.unit && <em>{f.unit}</em>}</div>;
  else input = <input id={id} type="text" value={v} onChange={(e) => set(e.target.value)} maxLength={f.key === "name" ? 64 : 160} />;
  return (
    <div className={`f${changed ? " chg" : ""}`}>
      {f.kind === "onoff" ? <div className="tog"><span className="name" id={`${id}-l`}>{f.label}</span>{input}</div> : <><label htmlFor={id}>{f.label}</label>{input}</>}
      {f.key === "name" && <span className="h">{bytes(v)} of {LIMITS.name} bytes</span>}
      {f.hint && <span className="h">{f.hint}</span>}
      {changed && !f.secret && <span className="was">was {was || "(blank)"}</span>}
      <span className="tech">{f.key}</span>
    </div>
  );
}

function RadioGroup({ r, mc }: { r: McRadio; mc: MeshCoreApi }) {
  const x = splitRadio(r.draft.settings.radio);
  const was = splitRadio(r.read.settings.radio);
  const set = (k: keyof typeof x, v: string) => mc.edit((d) => { d.settings.radio = joinRadio({ ...x, [k]: v }); });
  const preset = PRESETS.find((p) => sameValue(p.radio, joinRadio(x)));
  const fields = fieldsFor(r.read).filter((f) => f.group === "radio");
  const chg = (k: keyof typeof x) => (sameValue(x[k], was[k]) ? "" : " chg");
  return (
    <>
      <h1>Radio</h1>
      <p className="sub">Every radio in a mesh needs the same frequency, bandwidth, spreading factor and coding rate. The radio restarts after these change.</p>
      <RegionNote />
      <div className="fields">
        <div className="f" style={{ gridColumn: "1 / -1" }}>
          <label htmlFor="mc-preset">Suggested settings</label>
          <select id="mc-preset" value={preset?.title ?? ""} onChange={(e) => { const p = PRESETS.find((q) => q.title === e.target.value); if (p) mc.edit((d) => { d.settings.radio = p.radio; if (p.hashMode && "path.hash.mode" in d.settings) d.settings["path.hash.mode"] = p.hashMode; }); }}>
            <option value="">{preset ? "" : "Custom"}</option>
            {PRESETS.map((p) => <option key={p.title} value={p.title}>{p.title} · {p.radio.replace(/,/g, " / ")}</option>)}
          </select>
          <span className="h">Published by the MeshCore project. Use what your local mesh uses.</span>
        </div>
        <div className={`f${chg("freq")}`}><label htmlFor="mc-freq">Frequency</label><div className="unit"><input id="mc-freq" type="number" step="0.001" value={x.freq} onChange={(e) => set("freq", e.target.value)} /><em>MHz</em></div>{chg("freq") && <span className="was">was {was.freq}</span>}</div>
        <div className={`f${chg("bw")}`}><label htmlFor="mc-bw">Bandwidth</label><select id="mc-bw" value={x.bw} onChange={(e) => set("bw", e.target.value)}>{BANDWIDTHS.map((b) => <option key={b} value={b}>{b} kHz</option>)}{!BANDWIDTHS.includes(x.bw) && <option value={x.bw}>{x.bw} kHz</option>}</select>{chg("bw") && <span className="was">was {was.bw}</span>}</div>
        <div className={`f${chg("sf")}`}><label htmlFor="mc-sf">Spreading factor</label><select id="mc-sf" value={x.sf} onChange={(e) => set("sf", e.target.value)}>{[5, 6, 7, 8, 9, 10, 11, 12].map((n) => <option key={n} value={String(n)}>SF{n}</option>)}</select><span className="h">Higher reaches further but sends slower.</span>{chg("sf") && <span className="was">was SF{was.sf}</span>}</div>
        <div className={`f${chg("cr")}`}><label htmlFor="mc-cr">Coding rate</label><select id="mc-cr" value={x.cr} onChange={(e) => set("cr", e.target.value)}>{[5, 6, 7, 8].map((n) => <option key={n} value={String(n)}>4/{n}</option>)}</select>{chg("cr") && <span className="was">was 4/{was.cr}</span>}</div>
        {fields.map((f) => <McFieldBox key={f.key} f={f} r={r} mc={mc} />)}
      </div>
      {"fhss" in r.read.settings && <FhssGroup r={r} mc={mc} />}
    </>
  );
}

/**
 * Frequency hopping, on radios whose firmware reports it. The plan is one
 * setting: "off", a plan, or a plan and a mode.
 */
function FhssGroup({ r, mc }: { r: McRadio; mc: MeshCoreApi }) {
  const hop = parseFhss(r.draft.settings.fhss) ?? { on: false, plan: FHSS_US50, mode: "auto" as const };
  const was = r.read.settings.fhss ?? "";
  const changed = !sameValue(r.draft.settings.fhss, was);
  // Text boxes keep what was typed; the draft only changes once it's a number.
  const [text, setText] = useState(() => ({ low: trimThousandths(hop.plan.lowKhz), high: trimThousandths(hop.plan.highKhz), bw: trimThousandths(hop.plan.bwHz) }));
  const put = (f: Fhss) => mc.edit((d) => { d.settings.fhss = fhssText(f); });
  const plan = (p: Partial<FhssPlan>) => put({ ...hop, plan: { ...hop.plan, ...p } });
  const show = (p: FhssPlan) => setText({ low: trimThousandths(p.lowKhz), high: trimThousandths(p.highKhz), bw: trimThousandths(p.bwHz) });
  const num = (k: "low" | "high" | "bw", field: "lowKhz" | "highKhz" | "bwHz", v: string) => { setText((t) => ({ ...t, [k]: v })); const n = thousandths(v); if (Number.isFinite(n)) plan({ [field]: n }); };
  const int = (field: "count" | "orderSeed" | "spacingSeed", v: string) => { if (/^\d{1,10}$/.test(v)) plan({ [field]: Number(v) }); };
  const preset = FHSS_PRESETS.find((p) => planText(p.plan) === planText(hop.plan));
  const problem = hop.on ? planProblem(hop.plan) : undefined;
  const notes = hop.on && !problem ? planAdvisories(hop.plan) : [];
  return (
    <>
      <h1>Frequency hopping</h1>
      <p className="sub">The radio moves between channels on a shared schedule instead of staying on one frequency. Every radio on the mesh needs the same plan, and a radio on a fixed frequency can't hear one that is hopping.</p>
      <div className="fields">
        <div className={`f${changed ? " chg" : ""}`} style={{ gridColumn: "1 / -1" }}>
          <div className="tog"><span className="name" id="mc-fhss-l">Frequency hopping</span><button id="mc-fhss" className="sw" role="switch" aria-checked={hop.on} aria-labelledby="mc-fhss-l" onClick={() => put({ ...hop, on: !hop.on })} /></div>
          <span className="h">{hop.on ? "Hopping starts as soon as the plan is written. The radio then leaves the fixed frequency above." : "Off: the radio stays on the fixed frequency above."}</span>
          {changed && <span className="was">was {was}</span>}
          <span className="tech">fhss</span>
        </div>
        {hop.on && <>
          <div className="f" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="mc-fhss-preset">Suggested plans</label>
            <select id="mc-fhss-preset" value={preset?.title ?? ""} onChange={(e) => { const p = FHSS_PRESETS.find((q) => q.title === e.target.value); if (p) { put({ ...hop, plan: p.plan }); show(p.plan); } }}>
              <option value="">{preset ? "" : "Custom"}</option>
              {FHSS_PRESETS.map((p) => <option key={p.title} value={p.title}>{p.title}</option>)}
            </select>
          </div>
          <div className="f"><label htmlFor="mc-fhss-count">Channels</label><input id="mc-fhss-count" type="number" min={2} max={128} step={1} value={hop.plan.count} onChange={(e) => int("count", e.target.value)} /></div>
          <div className="f"><label htmlFor="mc-fhss-low">Lowest frequency</label><div className="unit"><input id="mc-fhss-low" type="text" inputMode="decimal" value={text.low} onChange={(e) => num("low", "lowKhz", e.target.value)} /><em>MHz</em></div></div>
          <div className="f"><label htmlFor="mc-fhss-high">Highest frequency</label><div className="unit"><input id="mc-fhss-high" type="text" inputMode="decimal" value={text.high} onChange={(e) => num("high", "highKhz", e.target.value)} /><em>MHz</em></div></div>
          <div className="f"><label htmlFor="mc-fhss-bw">Bandwidth</label><div className="unit"><input id="mc-fhss-bw" type="text" inputMode="decimal" value={text.bw} onChange={(e) => num("bw", "bwHz", e.target.value)} /><em>kHz</em></div></div>
          <div className="f"><label htmlFor="mc-fhss-sf">Spreading factor</label><select id="mc-fhss-sf" value={hop.plan.sf} onChange={(e) => plan({ sf: Number(e.target.value) })}>{[5, 6, 7, 8, 9, 10, 11, 12].map((n) => <option key={n} value={n}>SF{n}</option>)}</select></div>
          <div className="f"><label htmlFor="mc-fhss-cr">Coding rate</label><select id="mc-fhss-cr" value={hop.plan.cr} onChange={(e) => plan({ cr: Number(e.target.value) })}>{[...new Set([5, 6, 7, 8, hop.plan.cr])].map((n) => <option key={n} value={n}>4/{n}</option>)}</select></div>
          <div className="f"><label htmlFor="mc-fhss-mode">Mode</label><select id="mc-fhss-mode" value={hop.mode} onChange={(e) => put({ ...hop, mode: e.target.value as FhssMode })}>{FHSS_MODES.map(([m, label]) => <option key={m} value={m}>{label}</option>)}</select><span className="h">{FHSS_MODES.find(([m]) => m === hop.mode)?.[2]}</span></div>
          <div className="f"><label htmlFor="mc-fhss-order">Order seed</label><input id="mc-fhss-order" type="number" min={0} step={1} value={hop.plan.orderSeed} onChange={(e) => int("orderSeed", e.target.value)} /><span className="h">Picks the order the channels are visited in. Not a password: it adds no privacy.</span></div>
          <div className="f"><label htmlFor="mc-fhss-spacing">Spacing seed</label><input id="mc-fhss-spacing" type="number" min={0} step={1} value={hop.plan.spacingSeed} onChange={(e) => int("spacingSeed", e.target.value)} /><span className="h">0 spaces the channels evenly.</span></div>
          <div className="f" style={{ gridColumn: "1 / -1" }}>
            {problem ? <div className="check bad"><i>!</i>{problem}</div> : <>
              <span className="h">Channels {trimThousandths(spacingHz(hop.plan))} kHz apart, {cycleSeconds(hop.plan)} s to visit them all. Largest packet that takes under 0.4 s to send: {maxBytesInSlot(hop.plan)} bytes.</span>
              {notes.length > 0 && <span className="h">Checked against the US 902–928 MHz hopping rules. The radio doesn't enforce these unless its FCC switch (fhss.rules) is on, and this is not a compliance check.</span>}
              {notes.map((n) => <div key={n} className="check bad"><i>!</i>{n}</div>)}
            </>}
          </div>
        </>}
        {r.read.hop_key != null && !r.read.via && <HopKeyBox key={r.id} r={r} mc={mc} />}
      </div>
    </>
  );
}

/** The key that signs hopping beacons. It's set straight away and never saved by Forge. */
function HopKeyBox({ r, mc }: { r: McRadio; mc: MeshCoreApi }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [bad, setBad] = useState("");
  const on = r.read.hop_key !== "off";
  const set = async (k: string) => {
    setBusy(true); setMsg(""); setBad("");
    try { await mc.setHopKey(r.id, k); setMsg(k === "off" ? "The hopping key is off." : "The radio has the key. Copy it now if you need it for your other radios: it can't be read back."); }
    catch (e) { setBad(String(e)); } finally { setBusy(false); }
  };
  return (
    <div className="f" style={{ gridColumn: "1 / -1" }}>
      <label htmlFor="mc-hopkey">Hopping key: {on ? <>on, check code <span className="mono">{r.read.hop_key}</span></> : "off"}</label>
      <span className="h">Optional. With a key set, the radio only follows hopping radios that have the same key. It doesn't encrypt messages. Radios with the same key show the same check code.</span>
      <input id="mc-hopkey" type="text" className="mono" autoComplete="off" spellCheck={false} maxLength={32} placeholder="32 characters, 0-9 and a-f" value={key} onChange={(e) => { setKey(e.target.value.trim()); setMsg(""); }} />
      <div className="row" style={{ justifyContent: "flex-start", marginTop: 6, flexWrap: "wrap" }}>
        <button className="btn small" disabled={busy} onClick={() => { setKey(newHopKey()); setMsg("New key made. Set it on this radio, then paste the same key for each of the others."); setBad(""); }}>Make a new key</button>
        <button className="btn small" disabled={!key} onClick={() => navigator.clipboard.writeText(key).then(() => setMsg("Key copied."), () => setBad("Couldn't copy the key. Select it and copy it by hand."))}>Copy</button>
        <button className="btn small hot" disabled={busy || !hopKeyOk(key)} onClick={() => set(key)}>{busy ? "Setting…" : "Set key on this radio"}</button>
        {on && <button className="btn small" disabled={busy} onClick={() => set("off")}>Turn key off</button>}
      </div>
      <span className="h">Set straight away, not with Write. Backups don't include it, so keep your own copy.</span>
      {msg && <span className="h" role="status">{msg}</span>}
      {bad && <div className="check bad" role="alert"><i>!</i>{bad}</div>}
    </div>
  );
}

function LatLon({ r, mc }: { r: McRadio; mc: MeshCoreApi }) {
  const changed = r.draft.lat !== r.read.lat || r.draft.lon !== r.read.lon;
  const num = (s: string) => (s.trim() === "" ? null : Number(s));
  return (
    <div className={`f${changed ? " chg" : ""}`}>
      <span className="name">Location in adverts</span>
      <div className="unit"><input type="number" step="0.000001" aria-label="Latitude" value={r.draft.lat ?? ""} onChange={(e) => mc.edit((d) => { d.lat = num(e.target.value); })} /><em>lat</em></div>
      <div className="unit"><input type="number" step="0.000001" aria-label="Longitude" value={r.draft.lon ?? ""} onChange={(e) => mc.edit((d) => { d.lon = num(e.target.value); })} /><em>lon</em></div>
      <span className="h">0, 0 means no location. Who can see it depends on the radio's advert settings.</span>
      {changed && <span className="was">was {r.read.lat}, {r.read.lon}</span>}
    </div>
  );
}

function Security({ r, mc }: { r: McRadio; mc: MeshCoreApi }) {
  const [shown, setShown] = useState(false);
  const companion = r.read.kind === "companion";
  const guest = fieldsFor(r.read).find((f) => f.key === "guest.password");
  return (
    <>
      <h1>Passwords and PIN</h1>
      <div className="fields">
        {companion ? (
          <div className={`f${r.draft.ble_pin !== r.read.ble_pin ? " chg" : ""}`}>
            <label htmlFor="mc-pin">Bluetooth PIN</label>
            <div className="keyrow"><input id="mc-pin" type={shown ? "text" : "password"} inputMode="numeric" value={r.draft.ble_pin ?? ""} onChange={(e) => mc.edit((d) => { d.ble_pin = e.target.value === "" ? null : Number(e.target.value.replace(/\D/g, "")); })} autoComplete="off" />
              <button className="btn small" onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button></div>
            <span className="h">Six digits for a fixed PIN, or 0 to show a new random PIN on the radio's screen each time you pair.</span>
          </div>
        ) : (
          <div className={`f${r.draft.admin_password ? " chg" : ""}`}>
            <label htmlFor="mc-admin">New admin password</label>
            <div className="keyrow"><input id="mc-admin" type={shown ? "text" : "password"} value={r.draft.admin_password} onChange={(e) => mc.edit((d) => { d.admin_password = e.target.value; })} autoComplete="new-password" />
              <button className="btn small" onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button></div>
            <span className="h">Leave blank to keep the current one. Radios can't report their admin password, so Forge can't check it afterwards: keep it somewhere safe.</span>
          </div>
        )}
        {guest && <McFieldBox f={guest} r={r} mc={mc} />}
      </div>
    </>
  );
}

function McChannels({ r, mc }: { r: McRadio; mc: MeshCoreApi }) {
  const [slot, setSlot] = useState(0);
  const [shown, setShown] = useState(false);
  const used = (i: number) => { const c = r.draft.channels[i]; return !!c && (c.name.trim() !== "" || c.secret !== EMPTY_KEY); };
  const lastUsed = r.draft.channels.reduce((m, _c, i) => (used(i) ? i : m), -1);
  const visible = r.draft.channels.slice(0, Math.min(r.draft.channels.length, Math.max(lastUsed + 2, 8)));
  const c = r.draft.channels[slot];
  const was = r.read.channels[slot];
  if (!c) return <p className="empty">This radio reported no channels.</p>;
  const set = (p: Partial<typeof c>) => mc.edit((d) => { d.channels[slot] = { ...d.channels[slot], ...p }; });
  return (
    <>
      <h1>Channels</h1>
      <p className="sub">MeshCore channels use a 128-bit key. Everyone with the same name and key can read the channel. {r.read.max_channels} slots on this radio.</p>
      <div className="slots" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(78px, 1fr))" }}>
        {visible.map((x, i) => (
          <button key={i} className={`slot${used(i) ? " used" : ""}${i === slot ? " on" : ""}${JSON.stringify(x) !== JSON.stringify(r.read.channels[i]) ? " chg" : ""}`} onClick={() => { setSlot(i); setShown(false); }}>
            <b>{i}</b>{used(i) ? x.name || "Unnamed" : "empty"}
          </button>
        ))}
      </div>
      <div className="fields">
        <div className={`f${c.name !== was?.name ? " chg" : ""}`}>
          <label htmlFor="mc-chname">Name</label>
          <input id="mc-chname" type="text" value={c.name} onChange={(e) => set({ name: e.target.value })} />
          <span className="h">{bytes(c.name)} of {LIMITS.channelName} bytes. Names starting with # are hashtag channels in the MeshCore apps.</span>
        </div>
        <div className={`f${c.secret !== was?.secret ? " chg" : ""}`}>
          <span className="name">Key</span>
          <div className="keyrow">
            <input type={shown ? "text" : "password"} value={c.secret} onChange={(e) => set({ secret: e.target.value })} aria-label="Channel key" autoComplete="off" />
            <button className="btn small" onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button>
            <button className="btn small" onClick={() => navigator.clipboard?.writeText(c.secret).catch(() => {})}>Copy</button>
          </div>
          <div className="chips">
            <button className="chip" onClick={() => set({ secret: newMcKey() })}>New private key</button>
            <button className={`chip${c.secret === PUBLIC_KEY ? " on" : ""}`} onClick={() => set({ secret: PUBLIC_KEY, name: c.name || "Public" })}>Public channel key</button>
            <button className="chip" onClick={() => set({ name: "", secret: EMPTY_KEY })}>Empty this slot</button>
          </div>
          <span className="h">{c.secret === PUBLIC_KEY ? "The well-known Public key: anyone can read this channel." : c.secret === EMPTY_KEY ? "No key: this slot is unused." : "A private key: only radios with it can read the channel."}</span>
        </div>
      </div>
    </>
  );
}

// ---------- Review and write ----------

/**
 * Program a repeater or room server over the mesh, through the companion
 * radio on the cable: pick one it knows, log in with its admin password.
 */
function McRemoteCard({ via, name, onOpened }: { via: string; name: string; onOpened: (id: string, st: McState) => void }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<McContact[] | null>(null);
  const [pick, setPick] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const load = async () => {
    setMsg(""); setList(null);
    try { const l = await api.mcContacts(via); setList(l); setPick((p) => p || l[0]?.public_key || ""); }
    catch (e) { setMsg(e instanceof Error ? e.message : String(e)); setList([]); }
  };
  const go = async () => {
    setBusy(true); setMsg("Logging in over the mesh. Each setting is a round trip, so reading can take a minute or two.");
    try { const { id, state } = await api.mcRemoteOpen(via, pick, pass); setPass(""); setMsg(""); onOpened(id, state); }
    catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const hops = (c: McContact) => (c.hops == null ? "route unknown" : c.hops === 0 ? "direct" : `${c.hops} hop${c.hops === 1 ? "" : "s"}`);
  return (
    <div className="card" style={{ marginTop: 10 }}>
      <button className="linkish lbl" onClick={() => { const o = !open; setOpen(o); if (o && list === null) load(); }} aria-expanded={open}>Program a repeater over the mesh {open ? "▾" : "▸"}</button>
      {open && <>
        <p className="sub" style={{ margin: "6px 0" }}>Change a repeater or room server on a hill or a roof without climbing to it. {name} logs in with the admin password and carries the commands, encrypted.</p>
        {list === null ? <p className="sub">Reading {name}'s contacts…</p>
          : list.length === 0 ? <p className="sub">{msg || `${name} doesn't know any repeaters or room servers yet. They appear once it hears their advert.`}</p>
          : <form className="kitrow" onSubmit={(e) => { e.preventDefault(); if (pick && pass && !busy) go(); }}>
              <label style={{ flexBasis: "100%" }}>Radio<select value={pick} onChange={(e) => setPick(e.target.value)}>
                {list.map((c) => <option key={c.public_key} value={c.public_key}>{c.name || c.public_key.slice(0, 8)} · {c.kind === "room_server" ? "room server" : "repeater"} · {hops(c)}</option>)}
              </select></label>
              <label style={{ flex: 1 }}>Admin password<input type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} /></label>
              <button className="btn small hot" disabled={!pick || !pass || busy}>{busy ? "Reading…" : "Log in and read"}</button>
            </form>}
        {msg && list !== null && list.length > 0 && <p className="h" role="status" style={{ whiteSpace: "pre-line" }}>{msg}</p>}
        {list !== null && <div className="row" style={{ justifyContent: "flex-start" }}><button className="btn small" onClick={load} disabled={busy}>Refresh list</button></div>}
        <p className="sub" style={{ marginTop: 6 }}>Radio frequency changes aren't sent over the mesh: the repeater would drop off. Messages that reach {name} while Forge waits for answers show in the activity log below.</p>
      </>}
    </div>
  );
}

export function McReview({ mc, onClose }: { mc: MeshCoreApi; onClose: () => void }) {
  const r = mc.radio!;
  const [changes] = useState<Change[]>(() => mcChanges(r.read, r.draft));
  const [writing, setWriting] = useState(false);
  const [result, setResult] = useState<McWriteResult | null>(null);
  const [error, setError] = useState("");
  const write = async () => {
    setWriting(true); setError("");
    try {
      const res = await api.mcWrite(r.id, planForMc(r.read, r.draft));
      if (res.after) mc.written(r.id, res.after);
      setResult(res);
    } catch (e) { setError(String(e)); } finally { setWriting(false); }
  };
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="mcrv-h" onKeyDown={(e) => e.key === "Escape" && !writing && onClose()}>
      <div className="modal">
        <h2 id="mcrv-h">{result ? (result.verified ? "Done. The radio matches." : result.mismatches.length ? "Written, but not everything stuck" : "Written, but not saved") : `Write to ${r.read.settings.name || r.read.node_id}?`}</h2>
        <p className="sub" style={{ margin: "0 0 10px" }}>
          {result ? (result.verified ? `A snapshot of the new settings is saved.${result.restarted ? " The radio restarted to use its new radio settings; open it again to keep working with it." : ""}` : result.mismatches.length ? "The radio reported different values for these fields." : unsavedNote(result))
            : r.read.via
              ? `Each change goes over the mesh through ${r.read.via}, then the radio is read back over the mesh and compared. Nothing is written until you press Write.`
              : "Each change is sent, then the radio is read back and compared. Nothing is written until you press Write."}
        </p>
        {!result && <ChangeList changes={changes} />}
        {result && result.mismatches.length > 0 && unsavedNote(result) && <div className="errbox" style={{ marginBottom: 10 }}>{unsavedNote(result)}</div>}
        {result && result.mismatches.length > 0 && <ChangeList changes={result.mismatches} label="Radio reports" />}
        {result && (
          <div className="res">
            <div><span className="lbl">Sent</span><b>{result.written}</b></div>
            <div><span className="lbl">Read back</span><b>{changes.length - result.mismatches.length} of {changes.length}</b></div>
            <div className={result.verified ? "good" : "poor"}><span className="lbl">Result</span><b>{result.verified ? "Matches" : result.mismatches.length ? "Check" : "Not saved"}</b></div>
          </div>
        )}
        {error && <div className="errbox" style={{ marginTop: 10 }}>{error}</div>}
        <div className="row">
          {!result && <button className="btn" disabled={writing} onClick={onClose}>Cancel</button>}
          {!result && <button className="btn hot" disabled={writing || !changes.length} onClick={write} autoFocus>{writing ? "Writing and reading back…" : "Write and verify"}</button>}
          {result && <button className="btn" onClick={() => { if (result.restarted) mc.close(r.id); onClose(); }}>Close</button>}
        </div>
      </div>
    </div>
  );
}

export function McBar({ mc, onReview }: { mc: MeshCoreApi; onReview: () => void }) {
  const r = mc.radio;
  const pending = r ? mcChanges(r.read, r.draft) : [];
  const problems = r ? checkMc(r.read, r.draft) : [];
  if (!r) return null;
  return <>
    <button className="btn" onClick={mc.discard} disabled={!pending.length}>Discard edits</button>
    <button className="btn" onClick={mc.readAgain} disabled={mc.busy}>{mc.busy ? "Reading…" : "Read again"}</button>
    <button className="btn hot" onClick={onReview} disabled={!pending.length || problems.length > 0}>
      {problems.length ? `Fix ${problems.length} problem${problems.length === 1 ? "" : "s"} first` : `Review ${pending.length} change${pending.length === 1 ? "" : "s"}`}
    </button>
  </>;
}

// ---------- Team kits ----------

type Status = { state: "waiting" | "writing" | "done" | "failed"; msg?: string };

export function McTeam({ mc, skipPorts }: { mc: MeshCoreApi; skipPorts: string[] }) {
  const { kit, setKit, nums, setNums } = mc;
  const [status, setStatus] = useState<Record<string, Status>>({});
  const [confirm, setConfirm] = useState(false);
  const [shown, setShown] = useState(false);
  const [note, setNote] = useState("");
  const up = (p: Partial<McKit>) => setKit({ ...kit, ...p });
  const members = mc.radios.map((m, i) => ({ m, n: nums[m.id] ?? i + 1 }));
  const plans = members.map(({ m, n }) => {
    const d = mcKitDraft(m.read, kit, n);
    return { m, n, d, changes: mcChanges(m.read, d), problems: checkMc(m.read, d) };
  });
  const problems = [...checkMcKit(kit, members.map((x) => x.n), Math.min(40, ...mc.radios.filter((r) => r.read.kind === "companion").map((r) => r.read.max_channels || 40))),
    ...plans.flatMap((p) => p.problems.map((x) => `${mcMemberName(kit, p.n)}: ${x}`))];
  // Turning hopping on reaches repeaters and room servers before the radios people carry.
  const todo = kitWriteOrder(kit, plans.filter((p) => p.changes.length).map((p) => ({ ...p, read: p.m.read })));
  const cantHop = kitCantHop(kit, mc.radios.map((r) => r.read));
  const kitHop = kit.fhss === null ? undefined : parseFhss(kit.fhss);
  const kitHopPreset = kitHop?.on ? FHSS_PRESETS.find((p) => planText(p.plan) === planText(kitHop.plan)) : undefined;
  const running = Object.values(status).some((s) => s.state === "writing");
  const writeAll = async () => {
    setConfirm(false);
    for (const p of todo) {
      setStatus((s) => ({ ...s, [p.m.id]: { state: "writing" } }));
      try {
        const res = await api.mcWrite(p.m.id, planForMc(p.m.read, p.d));
        if (res.after) mc.written(p.m.id, res.after);
        setStatus((s) => ({ ...s, [p.m.id]: res.verified ? { state: "done", msg: res.restarted ? "Written and checked; restarting" : "Written and checked" } : { state: "failed", msg: [res.mismatches.length ? `${res.mismatches.length} value(s) didn't stick.` : "", unsavedNote(res)].filter(Boolean).join(" ") } }));
      } catch (e) { setStatus((s) => ({ ...s, [p.m.id]: { state: "failed", msg: String(e) } })); }
    }
  };
  const preset = PRESETS.find((p) => kit.radio && sameValue(p.radio, kit.radio));
  return (
    <div className="page">
      <div className="lbl">Team kit · MeshCore</div>
      <h1>Set up a whole team at once</h1>
      <p className="sub">One kit gives every radio its own name and the same radio settings and channels. Companion radios get the channels; repeaters and room servers get the name and radio settings. Each radio keeps its own identity key.</p>
      <div className="teamgrid">
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between", marginTop: 0, flexWrap: "wrap" }}>
            <input type="text" aria-label="Kit name" value={kit.name} onChange={(e) => up({ name: e.target.value })} style={{ flex: 1 }} />
            <button className="btn small" onClick={() => { if (window.confirm("Start a new kit? The current one's keys are gone unless you saved it.")) { setKit(newMcKit()); setStatus({}); } }}>New</button>
            <KitFileButtons name={kit.name} text={() => JSON.stringify(kit, null, 2)} onMsg={setNote}
              onOpened={(x) => { try { setKit(parseMcKit(x)); setNote("Kit opened."); } catch (e) { setNote(String(e instanceof Error ? e.message : e)); } }} />
          </div>
          {note && <p className="sub">{note}</p>}
          <div className="fields" style={{ marginTop: 10 }}>
            <div className="f"><label htmlFor="mck-name">Names</label><input id="mck-name" type="text" value={kit.namePattern} onChange={(e) => up({ namePattern: e.target.value })} /><span className="h">{"{n}"} is each radio's number: {mcMemberName(kit, 1)}, {mcMemberName(kit, 2)}…</span></div>
            <div className="f"><label htmlFor="mck-radio">Radio settings</label>
              <select id="mck-radio" value={kit.radio === null ? "" : preset?.title ?? "custom"} onChange={(e) => { const p = PRESETS.find((q) => q.title === e.target.value); up({ radio: p ? p.radio : null, hashMode: p ? p.hashMode ?? "0" : null }); }}>
                <option value="">Leave as is</option>
                {PRESETS.map((p) => <option key={p.title} value={p.title}>{p.title} · {p.radio.replace(/,/g, " / ")}</option>)}
                {kit.radio && !preset && <option value="custom">Custom · {kit.radio}</option>}
              </select>
              <span className="h">{REGION_NOTE}</span></div>
            <div className="f"><label htmlFor="mck-fhss">Frequency hopping</label>
              <select id="mck-fhss" value={kit.fhss === null ? "" : !kitHop?.on ? "off" : kitHopPreset?.title ?? "custom"}
                onChange={(e) => { const p = FHSS_PRESETS.find((q) => q.title === e.target.value); up({ fhss: e.target.value === "" ? null : p ? planText(p.plan) : "off" }); }}>
                <option value="">Leave as is</option>
                <option value="off">Off</option>
                {FHSS_PRESETS.map((p) => <option key={p.title} value={p.title}>{p.title}</option>)}
                {kitHop?.on && !kitHopPreset && <option value="custom">Custom · {kit.fhss}</option>}
              </select>
              <span className="h">{kitHop?.on ? "Written to repeaters and room servers first. Every radio on the mesh needs the same plan." : "Only radios whose firmware can hop have this setting."}</span>
              {cantHop.length > 0 && <div className="check bad"><i>!</i>{cantHop.length === 1 ? `${cantHop[0].settings.name || cantHop[0].node_id} can't hop with its firmware` : `${cantHop.length} radios can't hop with their firmware`} and won't hear the ones that do.</div>}
            </div>
            <div className="f"><label htmlFor="mck-tx">Transmit power</label><div className="unit"><input id="mck-tx" type="number" placeholder="Leave as is" value={kit.tx ?? ""} onChange={(e) => up({ tx: e.target.value === "" ? null : e.target.value })} /><em>dBm</em></div></div>
          </div>
          <div className="lbl" style={{ marginTop: 14 }}>Channels for companion radios</div>
          <label className="tick" style={{ marginTop: 6 }}><input type="checkbox" checked={kit.keepPublic} onChange={(e) => up({ keepPublic: e.target.checked })} />Keep the Public channel in slot 0</label>
          {kit.channels.map((c, i) => (
            <div className="kitrow" key={i}>
              <span className="kitch">{(kit.keepPublic ? 1 : 0) + i}</span>
              <input type="text" aria-label={`Channel ${i + 1} name`} value={c.name} onChange={(e) => up({ channels: kit.channels.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
              <input type={shown ? "text" : "password"} aria-label={`Channel ${i + 1} key`} value={c.secret} onChange={(e) => up({ channels: kit.channels.map((x, j) => (j === i ? { ...x, secret: e.target.value } : x)) })} style={{ fontFamily: "var(--f-data)", fontSize: 12 }} autoComplete="off" />
              <button className="btn small" onClick={() => up({ channels: kit.channels.map((x, j) => (j === i ? { ...x, secret: newMcKey() } : x)) })}>New key</button>
              {kit.channels.length > 1 && <button className="btn small" aria-label={`Remove channel ${i + 1}`} onClick={() => up({ channels: kit.channels.filter((_, j) => j !== i) })}>✕</button>}
            </div>
          ))}
          <div className="row" style={{ justifyContent: "flex-start" }}>
            <button className="btn small" onClick={() => up({ channels: [...kit.channels, { name: `Ch${kit.channels.length + 1}`, secret: newMcKey() }] })}>+ Add channel</button>
            <button className="btn small" onClick={() => setShown(!shown)}>{shown ? "Hide keys" : "Show keys"}</button>
          </div>
          <label className="tick" style={{ marginTop: 8 }}><input type="checkbox" checked={kit.clearOtherSlots} onChange={(e) => up({ clearOtherSlots: e.target.checked })} />Empty any other channel slots on the radios</label>
        </div>

        <div className="card">
          <div className="row" style={{ justifyContent: "space-between", marginTop: 0 }}>
            <div className="lbl">Radios ({members.length})</div>
            <button className="btn small" onClick={() => mc.openAll(skipPorts)} disabled={mc.busy || running}>{mc.busy ? "Opening…" : "Open every MeshCore radio plugged in"}</button>
          </div>
          {members.length === 0 && <p className="sub">No MeshCore radios open yet. Plug them in and open them.</p>}
          <div className="members">
            {plans.map((p) => {
              const st = status[p.m.id];
              return (
                <div key={p.m.id} className={`member${st?.state === "done" ? " ok" : st?.state === "failed" ? " bad" : ""}`}>
                  <div className="mhead">
                    <input className="num" type="number" min={1} aria-label="Radio number" value={p.n} onChange={(e) => setNums({ ...nums, [p.m.id]: Number(e.target.value) || 1 })} />
                    <b>{mcMemberName(kit, p.n)}</b>
                    <span className="sub">{kindLabel(p.m.read.kind)} · now {p.m.read.settings.name || p.m.read.node_id} · {p.m.read.node_id} · {p.m.id}</span>
                    <span className={`pill${st?.state === "done" ? " cool" : st?.state === "failed" ? " bad" : ""}`}>{st ? (st.state === "writing" ? "Writing…" : st.state === "done" ? `✓ ${st.msg}` : st.state === "failed" ? `✕ ${st.msg}` : "Waiting") : `${p.changes.length} change${p.changes.length === 1 ? "" : "s"}`}</span>
                  </div>
                  <ChangeList changes={p.changes} empty="This radio already matches the kit." />
                </div>
              );
            })}
          </div>
          {problems.length > 0 && <div className="errbox" style={{ marginTop: 10 }}>{problems.map((x) => <div key={x}>{x}</div>)}</div>}
          {mc.error && <div className="errbox" style={{ marginTop: 10, whiteSpace: "pre-line" }}>{mc.error}</div>}
          {isConnectTrouble(mc.error) && <ConnectTips open />}
          <div className="row">
            <button className="btn hot" disabled={!todo.length || problems.length > 0 || running} onClick={() => setConfirm(true)}>
              {todo.length ? `Review and write ${todo.length} radio${todo.length === 1 ? "" : "s"}` : members.length ? "Every radio matches the kit" : "Open radios first"}
            </button>
          </div>
        </div>
      </div>
      {confirm && (
        <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="mck-h" onKeyDown={(e) => e.key === "Escape" && setConfirm(false)}>
          <div className="modal">
            <h2 id="mck-h">Write "{kit.name}" to {todo.length} radio{todo.length === 1 ? "" : "s"}?</h2>
            <p className="sub" style={{ margin: "0 0 10px" }}>One radio at a time, then each is read back. Radios whose radio settings change restart afterwards.</p>
            <div className="diff">{todo.map((p) => <div className="d" key={p.m.id}><b>{mcMemberName(kit, p.n)}</b> <code>{p.m.read.node_id}</code> {p.changes.length} change{p.changes.length === 1 ? "" : "s"}</div>)}</div>
            <div className="row">
              <button className="btn" onClick={() => setConfirm(false)}>Cancel</button>
              <button className="btn hot" onClick={writeAll} autoFocus>Write and verify all</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

