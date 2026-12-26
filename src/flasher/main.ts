// The page: three steps, with the board session and file checks behind them.
import { CONNECT_TIPS, REGION_NOTE } from "../tips";
import { mb, readImage, type FirmwareImage } from "./image";
import { checkFit, explain, FlashSession, type Stage } from "./session";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const connectBtn = el<HTMLButtonElement>("connect"), disconnectBtn = el<HTMLButtonElement>("disconnect"), flashBtn = el<HTMLButtonElement>("flash");
const fileIn = el<HTMLInputElement>("file"), ok = el<HTMLInputElement>("ok"), tips = el<HTMLDetailsElement>("tips");
const supported = "serial" in navigator;

const STAGE: Record<Stage, string> = {
  checking: "Checking the board…", erasing: "Erasing the whole chip. This can take a minute…", writing: "Writing…", restarting: "Written and checked. Restarting the board…",
};

let session: FlashSession | null = null;
let port: SerialPort | null = null;
let image: FirmwareImage | null = null;
let busy: "" | "connect" | "file" | "flash" = "";

function log(line: string) {
  const box = el("log");
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  box.append(`${new Date().toLocaleTimeString()}  ${line}\n`);
  if (atEnd) box.scrollTop = box.scrollHeight;
}

function showError(text: string, withTips = false) {
  el("error").textContent = text;
  el("error").hidden = !text;
  if (withTips) tips.open = true;
  if (text) log(text);
}

/** Why the chosen file can't go on the connected board, if it can't. */
function mismatch(): string {
  if (!session || !image) return "";
  try { checkFit(session.board, image); return ""; } catch (e) { return (e as Error).message; }
}

function render() {
  const wrong = mismatch();
  connectBtn.disabled = !supported || !!busy;
  connectBtn.hidden = !!session;
  connectBtn.textContent = busy === "connect" ? "Connecting…" : "Choose port";
  disconnectBtn.hidden = !session;
  disconnectBtn.disabled = !!busy;
  fileIn.disabled = !!busy;
  el("board").textContent = session ? `✓ Connected: ${session.board.chip} with ${mb(session.board.flashBytes)} of flash.` : "";
  el("fw").textContent = !image ? "" : wrong ? `✕ ${wrong}` : image.kind === "full"
    ? `✓ Full install for ${image.chip}, ${mb(image.data.length)}. Erases the whole board first. Use it for a new board or to change to different firmware.`
    : `✓ Update for ${image.chip}, ${mb(image.data.length)}. Writes only the app and keeps settings. Use it only when the board already runs this firmware.`;
  el("erase").hidden = image?.kind !== "full";
  ok.disabled = !!busy;
  flashBtn.disabled = !session || !image || !!busy || !!wrong || (image.kind === "full" && !ok.checked);
  flashBtn.textContent = busy === "flash" ? "Flashing…" : image?.kind === "full" ? "Erase and flash" : "Flash the board";
}

function progress(stage: Stage, percent: number) {
  el("prog").hidden = false;
  el("stage").textContent = stage === "writing" ? `${STAGE.writing} ${percent}%` : STAGE[stage];
  el("track").setAttribute("aria-valuenow", String(percent));
  el("fill").style.width = `${percent}%`;
}

async function endSession() {
  const s = session;
  session = null; port = null;
  await s?.close();
}

connectBtn.onclick = async () => {
  showError("");
  el("done").hidden = true; el("prog").hidden = true;
  busy = "connect"; render();
  try {
    port = await navigator.serial.requestPort();
    session = await FlashSession.connect(port, log);
    log(`Connected: ${session.board.chip}, ${mb(session.board.flashBytes)} of flash.`);
  } catch (e) {
    port = null;
    showError(explain(e), true);
  }
  busy = ""; render();
};

disconnectBtn.onclick = async () => {
  busy = "connect"; render();
  await endSession();
  log("Disconnected.");
  busy = ""; render();
};

fileIn.onchange = async () => {
  image = null; ok.checked = false; showError(""); el("done").hidden = true;
  const f = fileIn.files?.[0];
  if (f) {
    busy = "file"; render();
    try {
      image = readImage(f.name, new Uint8Array(await f.arrayBuffer()));
      log(`Chose ${f.name}: ${image.kind === "full" ? "full install" : "update"} for ${image.chip}, ${f.size} bytes.`);
    } catch (e) { showError(explain(e)); }
    busy = "";
  }
  render();
};

ok.onchange = render;

flashBtn.onclick = async () => {
  if (!session || !image) return;
  showError(""); el("done").hidden = true;
  busy = "flash"; render();
  try {
    await session.flash(image, progress);
    await endSession();
    el("done").textContent = "✓ Done. The firmware was written and checked, and the board is restarting. Give it about 30 seconds. If it doesn't start, press RESET or unplug it and plug it back in.";
    el("done").hidden = false;
    log("Done.");
  } catch (e) {
    showError(explain(e), true);
    // The board may be in any state now: start the next try from a fresh connection.
    await endSession();
  }
  el("prog").hidden = true; ok.checked = false;
  busy = ""; render();
};

el("copy").onclick = async () => {
  try { await navigator.clipboard.writeText(el("log").textContent ?? ""); el("copy").textContent = "Copied"; }
  catch { getSelection()?.selectAllChildren(el("log")); el("copy").textContent = "Selected, now copy it"; }
  setTimeout(() => { el("copy").textContent = "Copy log"; }, 2000);
};

addEventListener("beforeunload", (e) => { if (busy === "flash") e.preventDefault(); });

el("tiplist").append(...CONNECT_TIPS.map((t) => Object.assign(document.createElement("li"), { textContent: t })));
el("region").textContent = `After flashing, set the region on the device. ${REGION_NOTE}`;
el("unsupported").hidden = supported;
if (supported) {
  // The port drops for a moment on boards with built-in USB while they switch mode, so only act when idle.
  navigator.serial.addEventListener("disconnect", async (e) => {
    if (!busy && port && e.target === port) { await endSession(); showError("The board was unplugged. Connect it again.", true); render(); }
  });
}
render();
