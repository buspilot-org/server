/**
 * Reads a GTFS zip from untrusted input, with limits checked before and
 * while inflating (research/gtfs-jp-kit, "Guards on Buspilot's side").
 *
 * Only what GTFS needs: stored (0) and deflate (8) entries, no ZIP64, no
 * encryption. Entry sizes come from the central directory and are enforced
 * while inflating (`maxOutputLength`), so a lying header cannot blow up memory.
 */
import { inflateRawSync } from 'node:zlib';

export interface ZipLimits {
  /** Largest zip accepted (bytes). */
  maxZipBytes: number;
  /** Largest sum of uncompressed entry sizes (bytes). */
  maxTotalBytes: number;
  /** Largest uncompressed size of one entry (bytes). */
  maxEntryBytes: number;
  /** Largest uncompressed : compressed ratio for an entry bigger than 1 MB. */
  maxRatio: number;
  /** Most entries in the zip. */
  maxEntries: number;
}

export const defaultZipLimits: ZipLimits = {
  maxZipBytes: 50 * 1024 * 1024,
  maxTotalBytes: 500 * 1024 * 1024,
  maxEntryBytes: 400 * 1024 * 1024,
  maxRatio: 200,
  maxEntries: 200,
};

export class ZipError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ZipError';
  }
}

export interface ZipEntry {
  /** Name as stored (may include a folder). */
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** The central directory: entry names and sizes, checked against the limits. */
export function listZip(buf: Buffer, limits: ZipLimits = defaultZipLimits): ZipEntry[] {
  if (buf.length > limits.maxZipBytes) throw new ZipError('zip-too-large', `zip is ${buf.length} bytes, limit ${limits.maxZipBytes}`);
  // End of central directory: last 22 bytes plus at most a 64 KiB comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError('not-a-zip', 'no end of central directory');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipError('zip64', 'ZIP64 is not supported');
  if (count > limits.maxEntries) throw new ZipError('too-many-entries', `${count} entries, limit ${limits.maxEntries}`);
  if (cdOffset + cdSize > eocd) throw new ZipError('bad-zip', 'central directory out of range');

  const entries: ZipEntry[] = [];
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new ZipError('bad-zip', 'bad central directory entry');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localHeaderOffset = buf.readUInt32LE(p + 42);
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen);
    // Bit 11: UTF-8 names. Without it the name is usually cp437 or cp932; GTFS
    // file names are ASCII, so non-ASCII names are only ever ignored files.
    const name = nameBytes.toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw new ZipError('encrypted', `entry ${name} is encrypted`);
    if (name.endsWith('/')) continue; // folder
    if (method !== 0 && method !== 8) throw new ZipError('unsupported-method', `entry ${name} uses method ${method}`);
    if (size > limits.maxEntryBytes) throw new ZipError('entry-too-large', `entry ${name} is ${size} bytes, limit ${limits.maxEntryBytes}`);
    if (size > 1024 * 1024 && size > compressedSize * limits.maxRatio) {
      throw new ZipError('compression-ratio', `entry ${name} expands ${Math.round(size / Math.max(1, compressedSize))}×`);
    }
    total += size;
    if (total > limits.maxTotalBytes) throw new ZipError('total-too-large', `entries add up to more than ${limits.maxTotalBytes} bytes`);
    entries.push({ name, method, compressedSize, size, localHeaderOffset });
  }
  return entries;
}

/** The uncompressed bytes of one entry, never more than its declared size. */
export function readEntry(buf: Buffer, entry: ZipEntry): Buffer {
  const p = entry.localHeaderOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== LOCAL) throw new ZipError('bad-zip', `bad local header for ${entry.name}`);
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new ZipError('bad-zip', `entry ${entry.name} runs past the end`);
  const data = buf.subarray(start, end);
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.size) throw new ZipError('bad-zip', `stored entry ${entry.name} has two sizes`);
    return Buffer.from(data);
  }
  let out: Buffer;
  try {
    // maxOutputLength must be at least 1.
    out = inflateRawSync(data, { maxOutputLength: Math.max(1, entry.size) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ZipError(/buffer|length/i.test(msg) ? 'size-mismatch' : 'bad-deflate', `entry ${entry.name}: ${msg}`);
  }
  if (out.length !== entry.size) throw new ZipError('size-mismatch', `entry ${entry.name} is ${out.length} bytes, declared ${entry.size}`);
  return out;
}
