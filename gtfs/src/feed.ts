/**
 * Opens a GTFS zip: guards, file names, text decoding. Parsing the tables
 * into Buspilot's model is mapping (part 2); this only makes the text safe to
 * read.
 */
import type { ZipLimits } from './zip.ts';
import { defaultZipLimits, listZip, readEntry, ZipError } from './zip.ts';

/** GTFS / GTFS-JP files the import may read. Others are listed, never decoded. */
export const knownFiles = new Set([
  'agency.txt', 'agency_jp.txt', 'stops.txt', 'routes.txt', 'routes_jp.txt', 'trips.txt', 'stop_times.txt',
  'calendar.txt', 'calendar_dates.txt', 'shapes.txt', 'frequencies.txt', 'transfers.txt', 'feed_info.txt',
  'translations.txt', 'fare_attributes.txt', 'fare_rules.txt', 'office_jp.txt', 'pattern_jp.txt', 'levels.txt',
  'pathways.txt', 'attributions.txt',
]);

export interface FeedFiles {
  /** Decoded text of each known file, by base name (no folder). */
  text: Map<string, string>;
  /** All entry names, as stored. */
  entries: string[];
  /** Notes about what was tolerated (BOM, folder), for findings. */
  notes: string[];
}

export class FeedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'FeedError';
  }
}

// ignoreBOM keeps a BOM in the output, so it can be noted and removed below.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function openFeed(zip: Buffer, limits: ZipLimits = defaultZipLimits): FeedFiles {
  let entries;
  try {
    entries = listZip(zip, limits);
  } catch (err) {
    if (err instanceof ZipError) throw new FeedError(err.code, err.message);
    throw err;
  }
  const text = new Map<string, string>();
  const notes = new Set<string>();
  const folders = new Set<string>();
  for (const e of entries) {
    if (e.name.includes('\\') || e.name.split('/').some((part) => part === '..' || part === '')) {
      throw new FeedError('bad-entry-name', `entry name ${JSON.stringify(e.name)}`);
    }
    const parts = e.name.split('/');
    const base = parts[parts.length - 1] ?? '';
    if (base.startsWith('.') || e.name.startsWith('__MACOSX/') || !knownFiles.has(base)) {
      // Not read by us, but the validators see the whole zip: check that it
      // inflates to its declared size like everything else.
      try {
        readEntry(zip, e);
      } catch (err) {
        if (err instanceof ZipError) throw new FeedError(err.code, err.message);
        throw err;
      }
      continue;
    }
    if (parts.length > 2) throw new FeedError('nested-folders', `${e.name} is more than one folder deep`);
    if (parts.length === 2) folders.add(parts[0] ?? '');
    if (text.has(base)) throw new FeedError('duplicate-file', `${base} appears twice`);
    let raw: Buffer;
    try {
      raw = readEntry(zip, e);
    } catch (err) {
      if (err instanceof ZipError) throw new FeedError(err.code, err.message);
      throw err;
    }
    let decoded: string;
    try {
      decoded = utf8.decode(raw);
    } catch {
      throw new FeedError('not-utf8', `${base} is not UTF-8`);
    }
    if (decoded.charCodeAt(0) === 0xfeff) {
      decoded = decoded.slice(1);
      notes.add('utf8-bom');
    }
    text.set(base, decoded);
  }
  if (folders.size > 1) throw new FeedError('several-folders', 'GTFS files are spread over several folders');
  if (folders.size === 1) notes.add('files-in-folder');
  return { text, entries: entries.map((e) => e.name), notes: [...notes] };
}
