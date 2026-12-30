// Type any command to a MeshCore radio and see what it answers.
import { useEffect, useRef, useState } from "react";
import { MAX_SAVED, carriesSecret, commandProblem, commandWarnings, onlyReads, replyNote, saveCommands, savedCommands } from "./commands";
import type { McRadio, MeshCoreApi } from "./MeshCore";
import { mcChanges } from "./mc";

export function Commands({ r, mc }: { r: McRadio; mc: MeshCoreApi }) {
  const [text, setText] = useState("");
  const [saved, setSaved] = useState(savedCommands);
  const [asking, setAsking] = useState<string[]>([]);
  const [back, setBack] = useState(0); // steps back through earlier commands
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const talk = mc.talk[r.id] ?? { said: [], waiting: false, stale: false };
  const { said, waiting } = talk;
  const cmd = text.trim();
  const problem = cmd ? commandProblem(cmd) : undefined;
  const remote = !!r.read.via;
  const network = !remote && r.read.target?.kind === "tcp";
  const earlier = said.map((s) => s.command).filter((c, i, a) => c !== a[i + 1]);

  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [said.length, waiting]);

  const type = (t: string) => { setText(t); setAsking([]); setBack(0); };
  const send = async (sure: boolean) => {
    if (!cmd || problem || waiting) return;
    const warn = commandWarnings(cmd, { remote, network });
    if (warn.length && !sure) { setAsking(warn); return; }
    type("");
    box.current?.focus();
    await mc.runCommand(r.id, cmd, sure, !onlyReads(cmd));
  };
  const recall = (step: number) => {
    const n = Math.max(0, Math.min(earlier.length, back + step));
    setText(n ? earlier[earlier.length - n] : ""); setAsking([]); setBack(n);
  };
  const canSave = !!cmd && !problem && !saved.includes(cmd);
  return (
    <>
      <h1>Commands</h1>
      <p className="sub">Send any command this radio's firmware understands, including ones a custom firmware added. It goes straight to the radio, without the review Forge does for settings, and Forge can't tell what a custom command will do.</p>
      <div className="said" role="log" aria-label="Commands and replies" tabIndex={0}>
        {!said.length && !waiting && <p className="empty">Nothing sent yet. Try <button className="linkish mono" onClick={() => { type("ver"); box.current?.focus(); }}><b>ver</b></button> to see the firmware version.</p>}
        {said.map((s) => (
          <div key={s.n}>
            <div className="cmd"><span className="t">{s.at}</span> <b>{s.command}</b></div>
            {s.reply?.text && <pre>{s.reply.text}</pre>}
            {s.reply && s.reply.status !== "reply" && <div className="note">{replyNote(s.reply)}</div>}
            {s.error && <div className="note bad">{s.error}</div>}
          </div>
        ))}
        {waiting && <div className="note">{remote ? "Waiting for an answer over the mesh. This can take 20 seconds." : "Waiting for an answer…"}</div>}
        <div ref={end} />
      </div>
      <form className="cmdrow" onSubmit={(e) => { e.preventDefault(); send(false); }}>
        <label htmlFor="mc-cmd">Command</label>
        <input id="mc-cmd" ref={box} type="text" className="mono" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={text}
          aria-describedby="mc-cmd-h" onChange={(e) => type(e.target.value)}
          onKeyDown={(e) => { if (e.key === "ArrowUp") { e.preventDefault(); recall(1); } else if (e.key === "ArrowDown") { e.preventDefault(); recall(-1); } }} />
        <button className="btn hot" disabled={!cmd || !!problem || waiting || asking.length > 0}>{waiting ? "Waiting…" : "Send"}</button>
        <button type="button" className="btn" disabled={!canSave || carriesSecret(cmd) || saved.length >= MAX_SAVED} onClick={() => setSaved(saveCommands([...saved, cmd]))}>Save</button>
      </form>
      <p className="h" id="mc-cmd-h">
        {problem ? <span className="bad">{problem}</span>
          : canSave && carriesSecret(cmd) ? "This looks like it has a password or key in it, so Forge won't save it."
          : "Up and down arrows bring back earlier commands. Replies stay on screen until you close the radio, and aren't saved."}
      </p>
      {asking.length > 0 && (
        <div className="card ask" role="alertdialog" aria-label="Before you send this">
          <b>Before you send <span className="mono">{cmd}</span></b>
          {asking.map((a) => <div key={a} className="check bad"><i>!</i>{a}</div>)}
          <div className="row"><button className="btn" autoFocus onClick={() => { setAsking([]); box.current?.focus(); }}>Don't send</button><button className="btn danger" onClick={() => send(true)}>Send anyway</button></div>
        </div>
      )}
      {talk.stale && (
        <div className="card ask" role="status">
          <span>The radio's settings may have changed. Read it again so the other pages show what it has now{mcChanges(r.read, r.draft).length > 0 ? ". Your unwritten edits will be discarded" : ""}.</span>
          <div className="row"><button className="btn small" onClick={mc.readAgain} disabled={mc.busy || waiting}>{mc.busy ? "Reading…" : "Read again"}</button></div>
        </div>
      )}
      {saved.length > 0 && <>
        <div className="lbl" style={{ marginTop: 18 }}>Saved commands</div>
        <ul className="saved">
          {saved.map((s) => (
            <li key={s}>
              <button className="chip mono" title="Put this in the command box" onClick={() => { type(s); box.current?.focus(); }}>{s}</button>
              <button className="btn small" aria-label={`Forget ${s}`} onClick={() => setSaved(saveCommands(saved.filter((x) => x !== s)))}>Forget</button>
            </li>
          ))}
        </ul>
      </>}
    </>
  );
}
