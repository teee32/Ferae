import { inflateRawSync } from 'node:zlib';

export interface ArchiveEntry {
  name: string;
  /** Uncompressed size declared by the central directory; enforced during inflation. */
  size: number;
  compressedSize: number;
  method: number;
  offset: number;
}

export class ArchiveFormatError extends Error {}
export class ArchiveLimitError extends Error {}

const END = 0x06054b50;
const END64 = 0x06064b50;
const END64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;

function view(data: Uint8Array): DataView { return new DataView(data.buffer, data.byteOffset, data.byteLength); }

function u64(bytes: DataView, offset: number): number {
  const value = bytes.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ArchiveFormatError('ZIP value is out of range');
  return Number(value);
}

function entryName(raw: Uint8Array, utf8: boolean): string {
  // Matches the previous decoder: flagged names are UTF-8, all others Latin-1.
  return utf8 ? new TextDecoder().decode(raw) : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('latin1');
}

/** List central-directory entries without decompressing anything. */
export function listArchive(data: Uint8Array, maximumEntries = Number.MAX_SAFE_INTEGER): ArchiveEntry[] {
  const bytes = view(data);
  let end = data.byteLength - 22;
  const lowest = Math.max(0, end - 0xffff);
  while (end >= lowest && bytes.getUint32(end, true) !== END) end -= 1;
  if (end < lowest || end < 0) throw new ArchiveFormatError('ZIP end record not found');
  let count = bytes.getUint16(end + 10, true);
  let directorySize = bytes.getUint32(end + 12, true);
  let directory = bytes.getUint32(end + 16, true);
  if (bytes.getUint16(end + 4, true) !== 0 || bytes.getUint16(end + 6, true) !== 0) throw new ArchiveFormatError('Multi-disk ZIP archives are not supported');
  if (count === 0xffff || directorySize === MAX32 || directory === MAX32) {
    const locator = end - 20;
    if (locator < 0 || bytes.getUint32(locator, true) !== END64_LOCATOR) throw new ArchiveFormatError('ZIP64 locator not found');
    const record = u64(bytes, locator + 8);
    if (record + 56 > data.byteLength || bytes.getUint32(record, true) !== END64) throw new ArchiveFormatError('ZIP64 end record not found');
    count = u64(bytes, record + 32);
    directorySize = u64(bytes, record + 40);
    directory = u64(bytes, record + 48);
  }
  if (directory + directorySize > data.byteLength) throw new ArchiveFormatError('ZIP central directory is truncated');
  if (count > maximumEntries) throw new ArchiveLimitError('ZIP archive has too many entries');
  const entries: ArchiveEntry[] = [];
  let cursor = directory;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > data.byteLength || bytes.getUint32(cursor, true) !== CENTRAL) throw new ArchiveFormatError('ZIP central directory is corrupt');
    const flags = bytes.getUint16(cursor + 8, true);
    const method = bytes.getUint16(cursor + 10, true);
    let compressedSize = bytes.getUint32(cursor + 20, true);
    let size = bytes.getUint32(cursor + 24, true);
    const nameLength = bytes.getUint16(cursor + 28, true);
    const extraLength = bytes.getUint16(cursor + 30, true);
    const commentLength = bytes.getUint16(cursor + 32, true);
    let offset = bytes.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > data.byteLength) throw new ArchiveFormatError('ZIP central directory is truncated');
    if (flags & 1) throw new ArchiveFormatError('Encrypted ZIP entries are not supported');
    if (size === MAX32 || compressedSize === MAX32 || offset === MAX32) {
      let field = extraStart;
      const extraEnd = extraStart + extraLength;
      let found = false;
      while (field + 4 <= extraEnd) {
        const id = bytes.getUint16(field, true);
        const length = bytes.getUint16(field + 2, true);
        let value = field + 4;
        if (value + length > extraEnd) break;
        if (id === 1) {
          // Fields are present only for the 32-bit values that overflowed, in this order.
          const fieldEnd = value + length;
          const take = (): number => {
            if (value + 8 > fieldEnd) throw new ArchiveFormatError('ZIP64 extra field is truncated');
            const result = u64(bytes, value); value += 8; return result;
          };
          if (size === MAX32) size = take();
          if (compressedSize === MAX32) compressedSize = take();
          if (offset === MAX32) offset = take();
          found = true;
          break;
        }
        field = value + length;
      }
      if (!found) throw new ArchiveFormatError('ZIP64 extra field is missing');
    }
    entries.push({ name: entryName(data.subarray(nameStart, nameStart + nameLength), Boolean(flags & 0x800)), size, compressedSize, method, offset });
    cursor = next;
  }
  return entries;
}

/**
 * Decompress one entry. Output can never exceed the declared size, so a forged
 * central directory cannot make the process inflate more than the caller admitted.
 */
export function readArchiveEntry(data: Uint8Array, entry: ArchiveEntry): Uint8Array {
  const bytes = view(data);
  if (entry.offset + 30 > data.byteLength || bytes.getUint32(entry.offset, true) !== LOCAL) throw new ArchiveFormatError('ZIP local header is corrupt');
  const start = entry.offset + 30 + bytes.getUint16(entry.offset + 26, true) + bytes.getUint16(entry.offset + 28, true);
  const end = start + entry.compressedSize;
  if (end > data.byteLength) throw new ArchiveFormatError('ZIP entry is truncated');
  const compressed = data.subarray(start, end);
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.size) throw new ArchiveFormatError('Stored ZIP entry size mismatch');
    return compressed.slice();
  }
  if (entry.method !== 8) throw new ArchiveFormatError('Unsupported ZIP compression method');
  let output: Buffer;
  try { output = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.size) }); }
  catch { throw new ArchiveFormatError('ZIP entry is corrupt or larger than its declared size'); }
  if (output.byteLength !== entry.size) throw new ArchiveFormatError('ZIP entry size does not match its declaration');
  return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
}
