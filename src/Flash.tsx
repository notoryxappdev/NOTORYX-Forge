// Flash an ESP32 board over USB, with the board's own layout from the pack.
import { useEffect, useState } from "react";
import { api, onFlash } from "./api";
import { BackupSheet, KeyLossGuard } from "./SafeFlash";
import { ConnectTips } from "./TipViews";
import { BUTTONS_ASK, isConnectTrouble } from "./tips";
import type { EspMode, EspPlan, EspProgress, EspResult, FirmwareTarget, Pack, PortInfo } from "./types";

const MB = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
const hex = (n: number) => `0x${n.toString(16)}`;

const STAGE: Record<EspProgress["stage"], string> = {
  connecting: "Putting the board in update mode…",
  buttons: BUTTONS_ASK,
  erasing: "Erasing the whole chip…",
  writing: "Writing",
  checking: "Checking what was written",
  restarting: "Restarting the board…",
};

/** Said wherever NOTORYX FHSS is about to go on a radio. */
export function FhssNotice() {
  return (
    <div className="banner" role="note" style={{ marginBottom: 12 }}>
      <b>Experimental firmware, not an official MeshCore release.</b>
      <div style={{ marginTop: 4 }}>A radio that has never hopped stays on its normal frequency until you turn frequency hopping on. While it hops, it can't hear normal MeshCore radios and they can't hear it, so move your whole group together.</div>
      <div style={{ marginTop: 4 }}>To go back, turn hopping off, then install MeshCore from the Firmware tab.</div>
    </div>
  );
}

export function EspFlashSheet({ pack, system, target, fhss = false, onClose }: { fhss?: boolean; pack: Pack; system: "meshtastic" | "meshcore"; target: FirmwareTarget; onClose: () => void }) {
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [looked, setLooked] = useState(false);
  const [port, setPort] = useState("");
  const [mode, setMode] = useState<EspMode>("update");
  const [plan, setPlan] = useState<EspPlan | null>(null);
  const [planErr, setPlanErr] = useState("");
  const [board, setBoard] = useState<EspResult | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState<"" | "check" | "flash">("");
  const [prog, setProg] = useState<EspProgress | null>(null);
  const [done, setDone] = useState<EspResult | null>(null);
  const [error, setError] = useState("");
  const [backingUp, setBackingUp] = useState(false);
  const [saved, setSaved] = useState<{ path: string; held: boolean } | null>(null);
  const platform = target.platform ?? "";
  const name = target.name ?? target.board;

  useEffect(() => onFlash(setProg), []);
  // Keep looking: a board gets another port when it goes into update mode.
  useEffect(() => {
    if (busy || done) return;
    let on = true;
    const look = () => api.listPorts().then((p) => {
      if (!on) return;
      const likely = p.filter((x) => x.likely_radio);
      setPorts(likely); setLooked(true);
      setPort((was) => likely.some((x) => x.port === was) ? was : likely.length === 1 ? likely[0].port : "");
    }).catch(() => {});
    look();
    const t = setInterval(look, 1500);
    return () => { on = false; clearInterval(t); };
  }, [busy, done]);
  useEffect(() => {
    setPlan(null); setPlanErr(""); setOk(false);
    api.espPlan(system, target, platform, mode).then(setPlan).catch((e) => setPlanErr(String(e)));
  }, [system, target, platform, mode]);
  useEffect(() => { setBoard(null); setError(""); setDone(null); setSaved(null); setOk(false); }, [port]);

  const chipWrong = !!(board && plan?.chip && board.chip !== plan.chip);
  const tooSmall = !!(board && plan && plan.needs_flash > board.flash_bytes);
  const canFlash = !!plan && !!port && !busy && !chipWrong && !tooSmall && (mode === "update" || ok || !!saved?.held);

  const check = () => {
    setBusy("check"); setError("");
    api.espIdentify(port).then(setBoard).catch((e) => setError(String(e))).finally(() => setBusy(""));
  };
  const flash = () => {
    setBusy("flash"); setError(""); setDone(null); setProg(null);
    api.espFlash(pack.root, port, system, target, platform, mode).then(setDone).catch((e) => setError(String(e))).finally(() => setBusy(""));
  };
  const pct = prog && prog.total ? Math.round((prog.done / prog.total) * 100) : 0;

  return (<>
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="esp-h" onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}>
      <div className="modal" style={{ width: "min(620px, 100%)" }}>
        <h2 id="esp-h">Install {fhss ? "NOTORYX FHSS" : system === "meshtastic" ? "Meshtastic" : "MeshCore"} on a {name}</h2>
        {fhss && <FhssNotice />}
        <p className="sub" style={{ margin: "0 0 12px" }}>Over USB. Every file's checksum is checked before the board is touched, and Forge stops if the board's chip or flash size doesn't match this firmware.</p>

        <div className="lbl">Board's port</div>
        <div className="espports">
          {ports.length === 0 && <span className="sub">No likely boards found. Try the tips below. Forge keeps looking.</span>}
          {ports.map((p) => (
            <label key={p.port} className={`espport${port === p.port ? " on" : ""}`}>
              <input type="radio" name="esp-port" checked={port === p.port} onChange={() => setPort(p.port)} disabled={!!busy} />
              <span><b>{p.label}</b> <code>{p.port}</code></span>
            </label>
          ))}
        </div>
        {looked && ports.length === 0 && <ConnectTips open />}

        <div className="lbl" style={{ marginTop: 12 }}>How</div>
        <div className="espmodes">
          <label className={`espport${mode === "update" ? " on" : ""}`}>
            <input type="radio" name="esp-mode" checked={mode === "update"} onChange={() => setMode("update")} disabled={!!busy} />
            <span><b>Update</b><br /><span className="sub">Writes only the app. The radio keeps its settings, keys and node list. Use this when the board already runs {system === "meshtastic" ? "Meshtastic" : fhss ? "MeshCore or NOTORYX FHSS" : "MeshCore"}.</span></span>
          </label>
          <label className={`espport${mode === "full" ? " on" : ""}`}>
            <input type="radio" name="esp-mode" checked={mode === "full"} onChange={() => setMode("full")} disabled={!!busy} />
            <span><b>Full install</b><br /><span className="sub">Erases the whole chip first, then writes everything. Needed for a new board or when switching between Meshtastic and MeshCore.</span></span>
          </label>
        </div>

        {planErr && <div className="errbox" style={{ marginTop: 10 }}>{planErr}</div>}
        {plan && (
          <div className="diff" style={{ marginTop: 10 }}>
            {plan.erase && <div className="d"><b>Erase</b> the whole chip</div>}
            {plan.steps.map((s) => <div className="d" key={s.file}><b>{s.what}</b> <span className="mono">at {hex(s.addr)} · {MB(s.size)}</span></div>)}
            <div className="d sub">Needs a board with at least {MB(plan.needs_flash)} of flash{plan.chip ? ` and an ${plan.chip} chip` : ""}.</div>
          </div>
        )}

        <div className="row" style={{ justifyContent: "flex-start", alignItems: "center" }}>
          <button className="btn small" onClick={check} disabled={!port || !!busy}>{busy === "check" ? "Checking…" : "Check the board"}</button>
          {board && <span className={`pill ${chipWrong || tooSmall ? "bad" : "cool"}`}>{board.chip} · {MB(board.flash_bytes)} flash{chipWrong ? " · wrong chip" : tooSmall ? " · not enough flash" : " · matches"}</span>}
          {!board && <span className="sub">Optional. Checking restarts the board.</span>}
        </div>

        {mode === "full" && (
          <KeyLossGuard why="A full install erases everything on this board: its identity, settings, channel keys and node list." disabled={!!busy || !!done}
            savedTo={saved?.held ? saved.path : undefined} onBackup={port && !saved ? () => setBackingUp(true) : undefined} ok={ok} setOk={setOk}
            cantBackup={saved && !saved.held ? `Its settings are saved at ${saved.path}, but its identity couldn't be.` : undefined} />
        )}

        {prog && busy === "flash" && (
          <div style={{ marginTop: 12 }} aria-live="polite">
            <div className="sub" style={prog.stage === "buttons" ? { color: "var(--heat)", fontWeight: 600 } : undefined}>{STAGE[prog.stage]}{prog.stage === "writing" || prog.stage === "checking" ? ` part ${prog.step} of ${prog.steps}${prog.stage === "writing" ? ` · ${pct}%` : ""}` : ""}</div>
            <div className="bar-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><div className="bar-fill" style={{ width: `${prog.stage === "writing" ? pct : prog.stage === "checking" || prog.stage === "restarting" ? 100 : 0}%` }} /></div>
          </div>
        )}
        {done && <div className="banner ok" style={{ marginTop: 12 }}>✓ Done. {done.written} part{done.written === 1 ? "" : "s"} written and checked on the {done.chip}. The board is restarting into the new firmware{system === "meshtastic" && mode === "full" ? "; give it about 30 seconds, then open it on the Radios tab" : ""}.{saved && mode === "full" ? " To put its identity and settings back, open it, then choose Restore from backup on the Firmware tab." : ""}</div>}
        {error && <div className="errbox" style={{ marginTop: 12 }}>{error}</div>}
        {isConnectTrouble(error) && <ConnectTips open />}

        <div className="row">
          <button className="btn" onClick={onClose} disabled={!!busy}>{done ? "Close" : "Cancel"}</button>
          <button className="btn hot" onClick={flash} disabled={!canFlash}>{busy === "flash" ? "Installing…" : mode === "full" ? "Erase and install" : "Install update"}</button>
        </div>
      </div>
    </div>
    {backingUp && <BackupSheet system={system} port={port} onDone={(path, held) => setSaved({ path, held })} onClose={() => setBackingUp(false)} />}
  </>);
}
