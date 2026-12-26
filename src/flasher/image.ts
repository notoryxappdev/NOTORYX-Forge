// Works out what a .bin file is from its contents, so the flasher can pick the
// right address itself and refuse files that would leave a board not starting.

export const PARTITION_TABLE_AT = 0x8000;
export const PARTITION_TABLE_SIZE = 0xc00;
const IMAGE_MAGIC = 0xe9;
const MAX_FILE = 64 * 1024 * 1024;

/** Chip numbers used in ESP32 image headers. */
const CHIPS: Record<number, string> = {
  0: "ESP32", 2: "ESP32-S2", 5: "ESP32-C3", 9: "ESP32-S3", 12: "ESP32-C2", 13: "ESP32-C6", 16: "ESP32-H2", 18: "ESP32-P4", 20: "ESP32-C61", 23: "ESP32-C5",
};

export interface Partition { type: number; subtype: number; offset: number; size: number; name: string }

export interface FirmwareImage {
  /** "full": bootloader, partition table and app, written at 0. "update": the app alone. */
  kind: "full" | "update";
  data: Uint8Array;
  /** The chip it was built for, such as "ESP32-S3". */
  chip: string;
  /** The least flash a board needs for it, as far as the file says. */
  needsFlash: number;
}

export const mb = (n: number) => `${(n / 1048576).toFixed(n % 1048576 ? 1 : 0)} MB`;

const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** Reads an ESP32 partition table. Empty when there isn't one. */
export function partitions(table: Uint8Array): Partition[] {
  const out: Partition[] = [];
  const v = viewOf(table);
  for (let o = 0; o + 32 <= Math.min(table.length, PARTITION_TABLE_SIZE); o += 32) {
    if (table[o] !== 0xaa || table[o + 1] !== 0x50) break;
    const raw = table.subarray(o + 12, o + 28);
    const end = raw.indexOf(0);
    out.push({
      type: table[o + 2], subtype: table[o + 3], offset: v.getUint32(o + 4, true), size: v.getUint32(o + 8, true),
      name: String.fromCharCode(...raw.subarray(0, end < 0 ? raw.length : end)),
    });
  }
  return out;
}

/** The main app's place: the first update slot, or "factory" on boards without one. */
export const appPartition = (ps: Partition[]): Partition | undefined =>
  ps.find((p) => p.type === 0 && p.subtype === 0x10) ?? ps.find((p) => p.type === 0 && p.subtype === 0);

function chipAt(b: Uint8Array, at: number): string {
  const id = viewOf(b).getUint16(at + 12, true);
  const chip = CHIPS[id];
  if (!chip) throw new Error("This firmware is for a chip this flasher doesn't know.");
  return chip;
}

/** Says what a firmware file is, or throws with the reason it can't be used. */
export function readImage(name: string, data: Uint8Array): FirmwareImage {
  if (!/\.bin$/i.test(name)) throw new Error("Choose a .bin file. UF2 and zip files are for other boards or tools.");
  if (!data.length) throw new Error("That file is empty.");
  if (data.length > MAX_FILE) throw new Error("That file is too big to be ESP32 firmware.");

  // A whole-flash file has a partition table inside. Its bootloader is at 0, or at 0x1000 on the original ESP32.
  const table = data.length > PARTITION_TABLE_AT + 32 ? partitions(data.subarray(PARTITION_TABLE_AT, PARTITION_TABLE_AT + PARTITION_TABLE_SIZE)) : [];
  if (table.length) {
    const boot = data[0] === IMAGE_MAGIC ? 0 : data[0x1000] === IMAGE_MAGIC ? 0x1000 : -1;
    const app = appPartition(table);
    if (boot < 0 || !app || data[app.offset] !== IMAGE_MAGIC) throw new Error("This full install file is damaged or incomplete. Download it again.");
    return { kind: "full", data, chip: chipAt(data, boot), needsFlash: Math.max(data.length, ...table.map((p) => p.offset + p.size)) };
  }

  // An app on its own has a description block straight after its headers.
  if (data.length > 0x120 && data[0] === IMAGE_MAGIC && viewOf(data).getUint32(0x20, true) === 0xabcd5432) {
    const project = String.fromCharCode(...data.subarray(0x50, 0x70)).split("\0")[0];
    if (/ota$/i.test(project)) throw new Error("This is the Bluetooth and Wi-Fi updater, not the main firmware. Choose the main firmware file.");
    return { kind: "update", data, chip: chipAt(data, 0), needsFlash: data.length };
  }
  throw new Error("This doesn't look like ESP32 firmware. Choose the board's firmware .bin file, not a file system or bootloader file. Nothing was written.");
}
