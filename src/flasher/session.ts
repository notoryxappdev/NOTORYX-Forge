// One board on one serial port, from connecting to restarting into new firmware.
import { ESPLoader, Transport } from "esptool-js";
import { appPartition, mb, partitions, PARTITION_TABLE_AT, PARTITION_TABLE_SIZE, type FirmwareImage } from "./image";
import { md5 } from "./md5";

export interface Board { chip: string; flashBytes: number }
export type Stage = "checking" | "erasing" | "writing" | "restarting";
export type OnProgress = (stage: Stage, percent: number) => void;
type Log = (line: string) => void;

/** The same speed the Forge app uses. esptool-js drops back to 115200 when a board can't keep up. */
const BAUD = 460_800;

export const BOOT_HELP = "Hold the board's BOOT button, press and release RESET, let go of BOOT, then try again.";

/** Everything that can be checked without writing. Throws with the reason. */
export function checkFit(board: Board, image: FirmwareImage): void {
  if (image.chip !== board.chip) throw new Error(`This firmware is for an ${image.chip} but the board is an ${board.chip}. Nothing was written.`);
  if (image.needsFlash > board.flashBytes) {
    throw new Error(`This firmware needs ${mb(image.needsFlash)} of flash but the board has ${mb(board.flashBytes)}, so it's probably for a different board. Nothing was written.`);
  }
}

/** Closing can wait forever on a board that was unplugged, so give up after a moment. */
const closeQuietly = (t: Transport) =>
  Promise.race([t.disconnect().catch(() => {}), new Promise<void>((r) => setTimeout(r, 2000))]);

/**
 * Restarts the board normally: reset held low for a moment with BOOT released.
 * Done here because the hard reset in esptool-js 0.7.1 only lets go of the
 * reset line and never pulls it, which leaves the board in update mode.
 */
async function restart(port: SerialPort): Promise<void> {
  try {
    await port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await new Promise((r) => setTimeout(r, 200));
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch { /* unplugged, or it already restarted by itself */ }
}

export class FlashSession {
  private constructor(private loader: ESPLoader, private transport: Transport, private port: SerialPort, readonly board: Board) {}

  /** Puts the board in update mode and reads its chip and flash size. Writes nothing to flash. */
  static async connect(port: SerialPort, log: Log): Promise<FlashSession> {
    const transport = new Transport(port);
    transport.trace = () => {}; // it would copy every step to the browser console
    let partial = "";
    const line = (s: string) => {
      // The hardware address identifies the board's owner's radio: keep it out of a log people paste.
      const text = (partial + s).trim();
      partial = "";
      if (text && !/^MAC:/i.test(text)) log(text);
    };
    const loader = new ESPLoader({
      transport, baudrate: BAUD,
      terminal: { clean() {}, writeLine: line, write: (s) => { partial += s; } },
    });
    try {
      await loader.main();
      const chip = loader.chip.CHIP_NAME;
      if (loader.secureDownloadMode) throw new Error("This board is locked by its maker (secure download mode), so it can't be flashed here.");
      if (!loader.IS_STUB) throw new Error(`This flasher doesn't support the ${chip} yet.`);
      const size = await loader.detectFlashSize();
      if (!size) throw new Error("Couldn't read how much flash the board has, so it isn't safe to write to it.");
      return new FlashSession(loader, transport, port, { chip, flashBytes: loader.flashSizeBytes(size as Parameters<ESPLoader["flashSizeBytes"]>[0]) });
    } catch (e) {
      await restart(port);
      await closeQuietly(transport);
      throw e;
    }
  }

  /** Checks, erases (full installs only), writes, compares with what the chip now holds, and restarts. */
  async flash(image: FirmwareImage, onProgress: OnProgress): Promise<void> {
    onProgress("checking", 0);
    checkFit(this.board, image);
    let address = 0;
    if (image.kind === "update") {
      const app = appPartition(partitions(await this.loader.readFlash(PARTITION_TABLE_AT, PARTITION_TABLE_SIZE)));
      if (!app) throw new Error("This board has no firmware to update. Use the full install file for it. Nothing was written.");
      if (image.data.length > app.size) throw new Error("This update is too big for the way this board is set up. Use the full install file. Nothing was written.");
      address = app.offset;
    }
    try {
      if (image.kind === "full") {
        onProgress("erasing", 0);
        await this.loader.eraseFlash();
      }
      onProgress("writing", 0);
      await this.loader.writeFlash({
        fileArray: [{ data: image.data, address }],
        flashMode: "keep", flashFreq: "keep", flashSize: "keep",
        eraseAll: false, compress: true,
        reportProgress: (_file, done, total) => onProgress("writing", total ? Math.floor((done / total) * 100) : 0),
        // esptool-js compares this with the chip's own MD5 of the written area and throws when they differ.
        calculateMD5Hash: md5,
      });
    } catch (e) {
      throw new Error(`${explain(e)} The flash didn't finish, so the board may not start until you flash it again. Trying again doesn't harm it.`);
    }
    onProgress("restarting", 100);
  }

  /** Restarts the board normally and lets go of the port. */
  async close(): Promise<void> {
    await restart(this.port);
    await closeQuietly(this.transport);
  }
}

/** Plain words for the errors people meet while connecting. */
export function explain(e: unknown): string {
  const err = e as { name?: string; message?: string };
  const msg = err?.message ?? String(e);
  if (err?.name === "NotFoundError") return "No port was chosen.";
  if (err?.name === "SecurityError") return "The browser blocked access to USB serial ports.";
  if (/failed to open|already open/i.test(msg)) return "Couldn't open the port. Another app or browser tab may be using it.";
  if (/failed to connect with the device/i.test(msg)) return `The board didn't go into update mode. ${BOOT_HELP}`;
  if (/device has been lost|serial data stream stopped|no serial data|timeout/i.test(msg)) return `Lost contact with the board. ${BOOT_HELP}`;
  if (/MD5 of file does not match/i.test(msg)) return "What's on the board doesn't match the file.";
  return msg;
}
