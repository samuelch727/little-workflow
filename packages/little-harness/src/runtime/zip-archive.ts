/** Reads a file in parts, so an archive larger than memory can still be opened. */
export type FileRangeReader = {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
};

export type ZipEntry = {
  /** The name as the archive has it, decoded. */
  readonly name: string;
  readonly directory: boolean;
  readonly symlink: boolean;
  readonly encrypted: boolean;
  /** 0 is stored, 8 is deflated. Others can't be read here. */
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly size: number;
  /** Date and time as `2026-12-30 08:05`. The format has no time zone. */
  readonly modified: string;
  /** Unix permissions, when the archive was made on a system that has them. */
  readonly mode?: number;
  /** Whether the name isn't UTF-8 and so depends on the encoding that was asked for. */
  readonly foreignName: boolean;
  readonly headerOffset: number;
};

export class ZipError extends Error {
  override readonly name = "ZipError";
}

const END_RECORD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_END_RECORD = 0x06064b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const END_RECORD_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const READ_AHEAD_BYTES = 1024 * 1024;

const u16 = (bytes: DataView, offset: number) => bytes.getUint16(offset, true);
const u32 = (bytes: DataView, offset: number) => bytes.getUint32(offset, true);
const u64 = (bytes: DataView, offset: number) => Number(bytes.getBigUint64(offset, true));
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Small files of an archive lie next to each other: one read serves many of them. */
function readAhead(source: FileRangeReader): FileRangeReader {
  let start = 0;
  let held = new Uint8Array(0);
  return {
    size: source.size,
    async read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > source.size) throw new ZipError("the archive is cut off");
      if (offset < start || offset + length > start + held.length) {
        const wanted = Math.min(source.size - offset, Math.max(length, READ_AHEAD_BYTES));
        const bytes = await source.read(offset, wanted);
        if (bytes.length !== wanted) throw new ZipError("the archive is cut off");
        start = offset;
        held = bytes as Uint8Array<ArrayBuffer>;
      }
      return held.subarray(offset - start, offset - start + length);
    },
  };
}

/** The archive's list of files, and a way to read each one. */
export type ZipArchive = {
  readonly entries: readonly ZipEntry[];
  /** The unpacked bytes. Refuses a file that turns out to be over `maxBytes`, and one that is damaged. */
  read(entry: ZipEntry, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
};

export type OpenZipOptions = {
  /** What names that aren't UTF-8 are written in, such as `big5`. */
  readonly encoding?: string;
  readonly maxEntries: number;
  readonly maxDirectoryBytes: number;
};

export async function openZip(source: FileRangeReader, options: OpenZipOptions): Promise<ZipArchive> {
  const decodeName = nameDecoder(options.encoding);
  const directory = await findDirectory(source);
  if (directory.count > options.maxEntries) throw new ZipError(`the archive has ${directory.count} files, more than the ${options.maxEntries} this shell can list`);
  if (directory.size > options.maxDirectoryBytes) throw new ZipError(`the archive's list of files is ${directory.size} bytes, more than this shell can read`);
  if (directory.offset + directory.size > source.size) throw new ZipError("the archive is cut off");
  const bytes = await source.read(directory.offset, directory.size);
  if (bytes.length !== directory.size) throw new ZipError("the archive is cut off");
  const entries = readEntries(bytes, directory.count, directory.shift, decodeName);
  const data = readAhead(source);
  return {
    entries,
    async read(entry, maxBytes, signal) {
      signal?.throwIfAborted();
      const header = viewOf(await data.read(entry.headerOffset, 30));
      if (u32(header, 0) !== LOCAL_HEADER) throw new ZipError("the archive is damaged");
      const start = entry.headerOffset + 30 + u16(header, 26) + u16(header, 28);
      if (entry.size > maxBytes || entry.compressedSize > maxBytes + maxBytes / 1000 + 1024) throw tooLarge(maxBytes);
      const packed = await data.read(start, entry.compressedSize);
      const unpacked = entry.method === 0 ? packed.slice() : await inflate(packed, maxBytes, signal);
      if (crc32(unpacked) !== entry.crc32) throw new ZipError("its checksum doesn't match, so the archive is damaged");
      return unpacked;
    },
  };
}

type Directory = { readonly offset: number; readonly size: number; readonly count: number; readonly shift: number };

async function findDirectory(source: FileRangeReader): Promise<Directory> {
  // The end record comes last, before a comment of up to 64 KiB.
  const tailBytes = Math.min(source.size, END_RECORD_BYTES + MAX_COMMENT_BYTES);
  const tailStart = source.size - tailBytes;
  const tail = viewOf(await source.read(tailStart, tailBytes));
  let end = tail.byteLength - END_RECORD_BYTES;
  while (end >= 0 && !(u32(tail, end) === END_RECORD && end + END_RECORD_BYTES + u16(tail, end + 20) <= tail.byteLength)) end -= 1;
  if (end < 0) throw new ZipError("it isn't a zip file, or it is cut off");
  if (u16(tail, end + 4) !== u16(tail, end + 6)) throw new ZipError("it is one part of a split archive");
  let count = u16(tail, end + 10);
  let size = u32(tail, end + 12);
  let offset = u32(tail, end + 16);
  let directoryEnd = tailStart + end;
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locatorAt = directoryEnd - 20;
    const locator = locatorAt < 0 ? undefined : viewOf(await source.read(locatorAt, 20));
    if (locator !== undefined && u32(locator, 0) === ZIP64_LOCATOR) {
      const recordAt = u64(locator, 8);
      if (recordAt + 56 > source.size) throw new ZipError("the archive is damaged");
      const record = viewOf(await source.read(recordAt, 56));
      if (u32(record, 0) !== ZIP64_END_RECORD) throw new ZipError("the archive is damaged");
      count = u64(record, 32);
      size = u64(record, 40);
      offset = u64(record, 48);
      directoryEnd = recordAt;
    }
  }
  // A program that unpacks itself has bytes in front that the offsets don't count.
  const shift = directoryEnd - size - offset;
  if (shift < 0) throw new ZipError("the archive is damaged");
  return { offset: offset + shift, size, count, shift };
}

function readEntries(bytes: Uint8Array, count: number, shift: number, decodeName: NameDecoder): ZipEntry[] {
  const view = viewOf(bytes);
  const entries: ZipEntry[] = [];
  let at = 0;
  while (entries.length < count) {
    if (at + 46 > bytes.length || u32(view, at) !== DIRECTORY_ENTRY) throw new ZipError("the archive is damaged");
    const madeBy = view.getUint8(at + 5);
    const flags = u16(view, at + 8);
    const nameBytes = bytes.subarray(at + 46, at + 46 + u16(view, at + 28));
    const extraStart = at + 46 + nameBytes.length;
    const extraEnd = extraStart + u16(view, at + 30);
    const next = extraEnd + u16(view, at + 32);
    if (next > bytes.length) throw new ZipError("the archive is damaged");
    const sizes = { size: u32(view, at + 24), compressedSize: u32(view, at + 20), headerOffset: u32(view, at + 42) };
    let unicodeName: Uint8Array | undefined;
    for (let extra = extraStart; extra + 4 <= extraEnd;) {
      const id = u16(view, extra);
      const start = extra + 4;
      const stop = start + u16(view, extra + 2);
      if (stop > extraEnd) break;
      if (id === 0x0001) {
        // Only the fields that didn't fit in 32 bits are here, in this order.
        let field = start;
        for (const key of ["size", "compressedSize", "headerOffset"] as const) {
          if (sizes[key] !== 0xffffffff) continue;
          if (field + 8 > stop) throw new ZipError("the archive is damaged");
          sizes[key] = u64(view, field);
          field += 8;
        }
      } else if (id === 0x7075 && stop - start > 5 && u32(view, start + 1) === crc32(nameBytes)) {
        unicodeName = bytes.subarray(start + 5, stop);
      }
      extra = stop;
    }
    const decoded = decodeName(unicodeName ?? nameBytes, unicodeName !== undefined || (flags & 0x800) !== 0);
    // Some Windows programs write folders with backslashes, which the format doesn't allow.
    const name = madeBy !== 3 && !decoded.name.includes("/") ? decoded.name.replaceAll("\\", "/") : decoded.name;
    const mode = madeBy === 3 || madeBy === 19 ? u32(view, at + 38) >>> 16 : 0;
    entries.push({
      name,
      directory: name.endsWith("/"),
      symlink: (mode & 0o170000) === 0o120000,
      encrypted: (flags & 1) !== 0,
      method: u16(view, at + 10),
      crc32: u32(view, at + 16),
      size: sizes.size,
      compressedSize: sizes.compressedSize,
      modified: dosTime(u16(view, at + 14), u16(view, at + 12)),
      ...(mode & 0o777 ? { mode: mode & 0o777 } : {}),
      foreignName: decoded.foreign,
      headerOffset: sizes.headerOffset + shift,
    });
    at = next;
  }
  return entries;
}

function dosTime(date: number, time: number): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${1980 + (date >> 9)}-${two((date >> 5) & 15)}-${two(date & 31)} ${two(time >> 11)}:${two((time >> 5) & 63)}`;
}

async function inflate(packed: Uint8Array, maxBytes: number, signal: AbortSignal | undefined): Promise<Uint8Array> {
  const reader = new Blob([packed as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read().catch(() => { throw new ZipError("its data is damaged"); });
      if (done) break;
      length += value.length;
      // The size in the list can be wrong, or a trap.
      if (length > maxBytes) throw tooLarge(maxBytes);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const unpacked = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    unpacked.set(chunk, at);
    at += chunk.length;
  }
  return unpacked;
}

const tooLarge = (maxBytes: number) => new ZipError(`it is larger than the ${maxBytes} bytes this shell can unpack in one file`);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[index]!) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

type NameDecoder = (bytes: Uint8Array, utf8: boolean) => { readonly name: string; readonly foreign: boolean };

/** The upper half of code page 437, which the format names for everything that isn't UTF-8. */
const CP437 =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
const ENCODING_NAMES: Readonly<Record<string, string>> = { cp932: "shift_jis", sjis: "shift_jis", cp936: "gbk", cp949: "euc-kr", cp950: "big5" };

function nameDecoder(encoding: string | undefined): NameDecoder {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const asked = encoding === undefined || /^(?:cp|ibm)?437$/iu.test(encoding) ? undefined : legacyDecoder(encoding);
  return (bytes, marked) => {
    try {
      return { name: utf8.decode(bytes), foreign: false };
    } catch {
      if (marked) return { name: new TextDecoder().decode(bytes), foreign: false };
      return {
        name: asked?.decode(bytes) ?? Array.from(bytes, (byte) => byte < 128 ? String.fromCharCode(byte) : CP437[byte - 128]).join(""),
        foreign: true,
      };
    }
  };
}

function legacyDecoder(encoding: string): TextDecoder {
  const name = encoding.toLowerCase();
  try {
    return new TextDecoder(ENCODING_NAMES[name] ?? name.replace(/^cp(125\d|866|874)$/u, "windows-$1").replace("windows-866", "ibm866"));
  } catch {
    throw new ZipError(`it doesn't know the encoding '${encoding}'`);
  }
}
