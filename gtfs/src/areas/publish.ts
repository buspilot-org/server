/**
 * Area files with each timetable build (server#173): built from the merged
 * file one prefecture at a time and uploaded next to it, content-addressed,
 * with their catalogue. The manifest names them (timetables.ts); the engine
 * downloads and serves them (engine/src/timetables/areas.ts).
 *
 * - `timetables/areas/<area id>/<version>.json.gz`: one area's file, gzipped
 *   (the version is a hash of the uncompressed JSON, so the same data keeps
 *   its key and phones download nothing).
 * - `timetables/areas/catalogue-<sha256 prefix>.json`: the catalogue.
 *
 * Feeds that only signed-in app clients may get (server#217) go into files and
 * a catalogue of their own under `timetables/restricted-areas/`.
 */
import { promisify } from 'node:util';
import { constants, gzip as gzipCb } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type { FeedAccess } from '../access.ts';
import type { Logger } from '../log.ts';
import type { Storage } from '../storage.ts';
import { checkKey, sha256Hex } from '../storage.ts';
import type { BuiltArea } from './build.ts';
import { AREA_FORMAT, buildAreas, catalogueJson } from './build.ts';
import type { Attribution } from './rows.ts';
import { areaPrefectures, readAreaRows } from './rows.ts';

const gzip = promisify(gzipCb);

export interface StoredObject {
  key: string;
  bytes: number;
  sha256: string;
}

/** What the manifest says about the area files. */
export interface ManifestAreas {
  v: typeof AREA_FORMAT;
  catalogue: StoredObject;
  files: (StoredObject & { id: string; version: string })[];
}

/** Every bucket key of these area files, the catalogue first. */
export function areaKeys(a: ManifestAreas | undefined): string[] {
  return a ? [a.catalogue.key, ...a.files.map((f) => f.key)] : [];
}

const FOLDERS: Record<FeedAccess, string> = { open: 'timetables/areas', restricted: 'timetables/restricted-areas' };

/** Builds the area files of the feeds with this access from the merged file at `path` and uploads them. */
export async function publishAreas(o: { path: string; access: FeedAccess; storage: Storage; log: Logger }): Promise<ManifestAreas> {
  const started = Date.now();
  const db = new DatabaseSync(o.path, { readOnly: true, allowExtension: false });
  const areas: (BuiltArea & { bytes: number })[] = [];
  const files: ManifestAreas['files'] = [];
  let provider: Attribution['provider'] | null = null;
  let skipped = 0;
  try {
    // One prefecture at a time: only one area's rows are in memory.
    for (const pref of areaPrefectures(db, o.access)) {
      const built = buildAreas(readAreaRows(db, pref, o.access).values(), o.access);
      skipped += built.skipped.length;
      for (const s of built.skipped) o.log.debug('operator not in the area files', { operatorId: s.operatorId, reason: s.reason });
      provider ??= built.provider;
      for (const a of built.areas) {
        const gz = await gzip(a.json, { level: constants.Z_BEST_COMPRESSION });
        const sha256 = sha256Hex(gz);
        const key = checkKey(`${FOLDERS[o.access]}/${a.id}/${a.version}.json.gz`);
        await o.storage.put(key, gz, sha256);
        areas.push({ ...a, json: '', bytes: gz.length });
        files.push({ id: a.id, version: a.version, key, bytes: gz.length, sha256 });
      }
    }
  } finally {
    db.close();
  }
  const catalogue = Buffer.from(catalogueJson(areas, provider));
  const sha256 = sha256Hex(catalogue);
  const key = checkKey(`${FOLDERS[o.access]}/catalogue-${sha256.slice(0, 16)}.json`);
  await o.storage.put(key, catalogue, sha256);
  o.log.info('area files published', {
    access: o.access, areas: files.map((f) => `${f.id}:${f.version}:${String(f.bytes)}`).join(','), skipped, ms: Date.now() - started,
  });
  return { v: AREA_FORMAT, catalogue: { key, bytes: catalogue.length, sha256 }, files };
}
