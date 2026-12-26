// A pretend ESP32-S3 on a pretend serial port, for tests. It speaks the real
// serial protocol, so the real esptool-js runs against it. Never shipped.
import { md5 } from "./md5";

export interface FakeOptions {
  chipId?: number;
  /** Size byte of the flash chip's id: 0x17 is 8 MB, 0x16 is 4 MB. */
  flashId?: number;
  /** Never answers, like a board that isn't in update mode. */
  silent?: boolean;
  /** Another app has the port. */
  inUse?: boolean;
  /** Flips one byte of everything written. */
  corrupt?: boolean;
}

const SPI_W0 = 0x60002058;
const le32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

export class FakeBoard {
  readonly flash = new Uint8Array(8 << 20).fill(0xff);
  readonly ops: number[] = [];
  readonly signals: SerialOutputSignals[] = [];
  open_ = false;
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  private out!: ReadableStreamDefaultController<Uint8Array>;
  private packet: number[] | null = null;
  private escaped = false;
  private reading = false;
  private defl = { at: 0, size: 0, parts: [] as Uint8Array[] };

  constructor(private o: FakeOptions = {}) {}

  get port() { return this as unknown as SerialPort; }
  getInfo() { return { usbVendorId: 0x10c4, usbProductId: 0xea60 }; }
  addEventListener() {}
  async setSignals(s: SerialOutputSignals) { this.signals.push(s); }

  async open() {
    if (this.o.inUse) throw new DOMException("Failed to open serial port.", "NetworkError");
    this.open_ = true;
    this.readable = new ReadableStream({ start: (c) => { this.out = c; } });
    this.writable = new WritableStream({ write: async (chunk) => { for (const b of chunk) await this.byte(b); } });
  }
  async close() { this.open_ = false; this.readable = null; this.writable = null; }

  private send(bytes: ArrayLike<number>) {
    const s = [0xc0];
    for (const b of Array.from(bytes)) b === 0xc0 ? s.push(0xdb, 0xdc) : b === 0xdb ? s.push(0xdb, 0xdd) : s.push(b);
    this.out.enqueue(Uint8Array.from([...s, 0xc0]));
  }
  private reply(op: number, value = 0, data: number[] = []) {
    this.send([1, op, data.length + 2, 0, ...le32(value), ...data, 0, 0]);
  }

  private async byte(b: number) {
    if (b === 0xc0) {
      const p = this.packet;
      if (p?.length) { this.packet = null; await this.handle(Uint8Array.from(p)); } else this.packet = [];
    } else if (this.packet) {
      if (this.escaped) { this.packet.push(b === 0xdc ? 0xc0 : 0xdb); this.escaped = false; }
      else if (b === 0xdb) this.escaped = true;
      else this.packet.push(b);
    }
  }

  private async handle(p: Uint8Array) {
    if (this.o.silent) return;
    if (this.reading) { this.reading = false; return; } // the 4-byte "got it" after flash data
    const op = p[1], v = new DataView(p.buffer, 8), arg = (i: number) => v.getUint32(i * 4, true);
    this.ops.push(op);
    switch (op) {
      case 0x08: for (let i = 0; i < 8; i++) this.reply(op, 0x20120707); break; // sync
      case 0x14: this.reply(op, 0, [...le32(0), 0, 0, 0, 0, 0, 0, 0, 0, ...le32(this.o.chipId ?? 9), ...le32(0)]); break; // security info
      case 0x0a: this.reply(op, arg(0) === SPI_W0 ? ((this.o.flashId ?? 0x17) << 16) | 0x40c8 : 0); break; // read register
      case 0x06: this.reply(op); this.send([0x4f, 0x48, 0x41, 0x49]); break; // the stub says OHAI
      case 0xd0: this.flash.fill(0xff); this.reply(op); break; // erase
      case 0xd2: { // read flash
        const data = this.flash.slice(arg(0), arg(0) + arg(1));
        this.reply(op); this.reading = true; this.send(data);
        break;
      }
      case 0x10: this.defl = { size: arg(0), at: arg(3), parts: [] }; this.reply(op); break;
      case 0x11: this.defl.parts.push(p.slice(24, 24 + arg(0))); this.reply(op); break;
      case 0x12: {
        const z = new Blob(this.defl.parts as BlobPart[]).stream().pipeThrough(new DecompressionStream("deflate"));
        const raw = new Uint8Array(await new Response(z).arrayBuffer());
        if (this.o.corrupt) raw[raw.length >> 1] ^= 1;
        this.flash.set(raw.subarray(0, this.defl.size), this.defl.at);
        this.reply(op);
        break;
      }
      case 0x13: this.reply(op, 0, md5(this.flash.slice(arg(0), arg(0) + arg(1))).match(/../g)!.map((h) => parseInt(h, 16))); break;
      default: this.reply(op);
    }
  }
}

/** A partition table entry. */
export function part(type: number, subtype: number, offset: number, size: number, name: string): Uint8Array {
  const e = new Uint8Array(32);
  e.set([0xaa, 0x50, type, subtype, ...le32(offset), ...le32(size), ...Array.from(name, (c) => c.charCodeAt(0))]);
  return e;
}

/** An update file: image header, description block, then filler. */
export function appFile(chipId = 9, size = 40_000, project = "arduino-lib-builder"): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + (i >> 8) * 7) & 255;
  b[0] = 0xe9; b[12] = chipId; b[13] = 0;
  b.set([0x32, 0x54, 0xcd, 0xab], 0x20);
  b.fill(0, 0x50, 0x70);
  b.set(Array.from(project, (c) => c.charCodeAt(0)), 0x50);
  return b;
}

export const TABLE = [part(1, 2, 0x9000, 0x5000, "nvs"), part(0, 0x10, 0x10000, 0x330000, "app0"), part(1, 0x82, 0x670000, 0x180000, "spiffs")];

/** A full install file. The original ESP32 (chip 0) keeps its bootloader at 0x1000. */
export function fullFile(chipId = 9, table = TABLE): Uint8Array {
  const app = appFile(chipId);
  const b = new Uint8Array(0x10000 + app.length).fill(0xff);
  const boot = chipId === 0 ? 0x1000 : 0;
  b.set([0xe9, 3, 2, 0x3f, 0, 0, 0, 0, 0, 0, 0, 0, chipId, 0], boot);
  table.forEach((e, i) => b.set(e, 0x8000 + i * 32));
  b.set(app, 0x10000);
  return b;
}
