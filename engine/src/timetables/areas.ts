/**
 * The area files of the rider app's search (server#95, docs/area-files.md),
 * built by the gtfs service with each timetable build and named in its
 * manifest (server#173). Kept in the data folder and served from there, so
 * the engine holds only the catalogue in memory:
 *
 * - `sync(manifestAreas)`: downloads the catalogue and every area file it
 *   doesn't have yet, checks their sizes and sha256, then switches to the new
 *   catalogue. A failed download keeps the current one.
 * - A replaced area file still answers for KEEP_REPLACED_MS (a catalogue
 *   cached at the edge or on a phone may still name it), then it is deleted.
 * - `open()` at start serves the last catalogue of the data folder; files
 *   left from before the start count as replaced at the start.
 *
 * One instance per kind, each with its own folder: the open files, and those
 * of feeds that only signed-in clients get (server#217).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { constants, gzip as gzipCb } from 'node:zlib';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { TimetableSource } from './source.ts';
import { checkKey } from './source.ts';

const gzip = promisify(gzipCb);

/**
 * How long a replaced file still answers: the catalogue's max-age at the edge
 * plus at the client (300 s each), with a margin.
 */
export const KEEP_REPLACED_MS = 11 * 60 * 1000;

const CURRENT = 'current.json';
const AREA_ID = /^jp-\d{2}$/;
const VERSION = /^[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;

interface StoredObject {
  key: string;
  bytes: number;
  sha256: string;
}

/** The manifest's `areas` or `restrictedAreas` (gtfs/src/areas/publish.ts). */
export interface ManifestAreas {
  v: 1;
  catalogue: StoredObject;
  files: (StoredObject & { id: string; version: string })[];
}

export interface AreaFile {
  version: string;
  gzip: Buffer;
}

export interface Catalogue {
  json: string;
  gzip: Buffer;
  etag: string;
}

export interface AreaFilesMetrics {
  /** First 16 hex characters of the catalogue's sha256 (its ETag), or null before the first. */
  catalogue: string | null;
  areas: number;
  downloads: number;
  failures: number;
  lastSwitchAt: string | null;
}

const isObject = (o: unknown): o is StoredObject => {
  const x = o as Partial<StoredObject> | null;
  return typeof x?.key === 'string' && typeof x.bytes === 'number' && typeof x.sha256 === 'string' && SHA256.test(x.sha256);
};

/** open: for anyone. restricted: only for signed-in clients (server#217). */
export type AreaKind = 'open' | 'restricted';
const FOLDERS: Record<AreaKind, string> = { open: 'areas', restricted: 'restricted-areas' };

/** The manifest's `areas` if it is one this engine reads; throws on a malformed one. */
export function parseManifestAreas(a: unknown, kind: AreaKind): ManifestAreas | null {
  if (a === undefined || a === null) return null;
  const m = a as Partial<ManifestAreas>;
  if (m.v !== 1) return null;
  if (!isObject(m.catalogue) || !Array.isArray(m.files)) throw new Error('manifest areas not readable');
  for (const f of m.files) {
    if (!isObject(f) || typeof f.id !== 'string' || !AREA_ID.test(f.id) || typeof f.version !== 'string' || !VERSION.test(f.version)) {
      throw new Error('manifest area file not readable');
    }
    checkKey(f.key);
  }
  checkKey(m.catalogue.key);
  // A mix-up of the two kinds must not put a restricted file at the public address (server#217).
  const prefix = `timetables/${FOLDERS[kind]}/`;
  if (![m.catalogue, ...m.files].every((f) => f.key.startsWith(prefix))) throw new Error(`manifest area files outside ${prefix}`);
  return m as ManifestAreas;
}

const fileName = (id: string, version: string): string => `${id}-${version}.json.gz`;
const catalogueName = (sha256: string): string => `catalogue-${sha256.slice(0, 16)}.json`;
const sha256Hex = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export class AreaFiles {
  readonly #source: TimetableSource;
  readonly #dir: string;
  readonly #kind: AreaKind;
  readonly #log: Logger;
  readonly #now: () => number;
  #current: ManifestAreas | null = null;
  #catalogue: Catalogue | null = null;
  /** File names the current catalogue names. */
  #names = new Set<string>();
  /** File names no longer named, with when they were replaced. */
  readonly #replaced = new Map<string, number>();
  /** The catalogue file `current.json` names (kept on disk for the next start). */
  #recorded: string | null = null;
  #syncing: Promise<boolean> | null = null;
  #warnedMissing = false;
  readonly metrics: AreaFilesMetrics = { catalogue: null, areas: 0, downloads: 0, failures: 0, lastSwitchAt: null };

  constructor(o: { source: TimetableSource; dataDir: string; log: Logger; kind?: AreaKind; now?: () => number }) {
    this.#source = o.source;
    this.#kind = o.kind ?? 'open';
    this.#dir = join(o.dataDir, FOLDERS[this.#kind]);
    this.#log = o.log;
    this.#now = o.now ?? Date.now;
  }

  /** A catalogue is served (until then the endpoints answer 503). */
  get loaded(): boolean {
    return this.#catalogue !== null;
  }

  catalogue(): Catalogue | null {
    return this.#catalogue;
  }

  /** One area's file, gzipped, if the current catalogue names it or it was replaced within KEEP_REPLACED_MS. */
  async file(id: string, version: string): Promise<AreaFile | null> {
    if (!AREA_ID.test(id) || !VERSION.test(version)) return null;
    const name = fileName(id, version);
    if (!this.#names.has(name)) {
      const at = this.#replaced.get(name);
      if (at === undefined || this.#now() - at > KEEP_REPLACED_MS) return null;
    }
    try {
      return { version, gzip: await readFile(join(this.#dir, name)) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  /** Serves the last catalogue of the data folder, if its files are all there. */
  async open(): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    let current: ManifestAreas | null;
    try {
      current = parseManifestAreas(JSON.parse(await readFile(join(this.#dir, CURRENT), 'utf8')), this.#kind);
    } catch {
      current = null;
    }
    const now = this.#now();
    // What is there from before the start counts as replaced now (deleted after KEEP_REPLACED_MS).
    for (const name of await readdir(this.#dir)) {
      if (name.endsWith('.json.gz')) this.#replaced.set(name, now);
      if (name.endsWith('.tmp')) await rm(join(this.#dir, name), { force: true });
    }
    if (!current) {
      this.#log.warn('no area files yet: their endpoint answers 503 until the first sync', { kind: this.#kind });
      return;
    }
    try {
      for (const f of current.files) await this.#checkLocal(fileName(f.id, f.version), f);
      const json = await this.#checkLocal(catalogueName(current.catalogue.sha256), current.catalogue);
      await this.#switch(current, json);
      this.#recorded = catalogueName(current.catalogue.sha256);
      this.#log.info('area files opened', { kind: this.#kind, catalogue: this.metrics.catalogue, areas: current.files.length });
    } catch (err) {
      this.#log.warn('last area files not usable: waiting for the next sync', { kind: this.#kind, error: errorMessage(err) });
    }
  }

  /** Switches to the area files the manifest names (`manifest.areas`). True if it switched. Concurrent calls share one run. */
  sync(manifestAreas: unknown): Promise<boolean> {
    this.#syncing ??= this.#sync(manifestAreas).finally(() => { this.#syncing = null; });
    return this.#syncing;
  }

  async #sync(manifestAreas: unknown): Promise<boolean> {
    try {
      const next = parseManifestAreas(manifestAreas, this.#kind);
      if (!next) {
        if (!this.#warnedMissing) {
          this.#log.warn(manifestAreas === undefined || manifestAreas === null
            ? 'the timetable manifest names no area files of this kind (an older gtfs service?)'
            : 'the timetable manifest has area files of another format: kept the current ones', { kind: this.#kind });
        }
        this.#warnedMissing = true;
        return false;
      }
      if (next.catalogue.sha256 === this.#current?.catalogue.sha256) return false;
      await mkdir(this.#dir, { recursive: true });
      for (const f of next.files) {
        const name = fileName(f.id, f.version);
        if (this.#names.has(name) || this.#replaced.has(name)) {
          try {
            await this.#checkLocal(name, f);
            continue;
          } catch {
            // Not there or not the right one: download it again.
          }
        }
        await this.#download(f, name);
      }
      const catalogue = await this.#source.get(next.catalogue.key, next.catalogue.bytes);
      if (!catalogue) throw new Error(`catalogue ${next.catalogue.key} named in the manifest is missing`);
      if (catalogue.length !== next.catalogue.bytes || sha256Hex(catalogue) !== next.catalogue.sha256) throw new Error('catalogue: size or sha256 does not match the manifest');
      await writeAtomic(join(this.#dir, catalogueName(next.catalogue.sha256)), catalogue);
      await this.#switch(next, catalogue.toString('utf8'));
      this.#log.info('area files switched', { kind: this.#kind, catalogue: this.metrics.catalogue, areas: next.files.map((f) => `${f.id}:${f.version}:${String(f.bytes)}`).join(',') });
      try {
        await writeAtomic(join(this.#dir, CURRENT), Buffer.from(JSON.stringify(next)));
        this.#recorded = catalogueName(next.catalogue.sha256);
      } catch (err) {
        this.#log.warn('area files in use, but not recorded for the next start', { error: errorMessage(err) });
      }
      return true;
    } catch (err) {
      this.metrics.failures++;
      this.#log.error('area files sync failed: kept the current ones', { kind: this.#kind, error: errorMessage(err), catalogue: this.metrics.catalogue });
      return false;
    } finally {
      await this.#dropExpired();
    }
  }

  async #download(f: StoredObject, name: string): Promise<void> {
    const path = join(this.#dir, name);
    const tmp = `${path}.${String(process.pid)}.tmp`;
    try {
      const written = await this.#source.download(f.key, tmp, f.bytes);
      if (!written) throw new Error(`area file ${f.key} named in the manifest is missing`);
      if (written.bytes !== f.bytes || written.sha256 !== f.sha256) throw new Error(`area file ${f.key}: size or sha256 does not match the manifest`);
      await rename(tmp, path);
      this.metrics.downloads++;
      // Not named until the switch: if the sync fails later, it is deleted like a replaced file.
      if (!this.#names.has(name)) this.#replaced.set(name, this.#now());
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  /** The local file's content, if it has the expected size and sha256. */
  async #checkLocal(name: string, f: StoredObject): Promise<string> {
    const body = await readFile(join(this.#dir, name));
    if (body.length !== f.bytes || sha256Hex(body) !== f.sha256) throw new Error(`${name}: size or sha256 does not match`);
    return body.toString('utf8');
  }

  async #switch(next: ManifestAreas, json: string): Promise<void> {
    const gz = await gzip(json, { level: constants.Z_BEST_COMPRESSION });
    const now = this.#now();
    const names = new Set(next.files.map((f) => fileName(f.id, f.version)));
    for (const name of this.#names) if (!names.has(name)) this.#replaced.set(name, now);
    for (const name of names) this.#replaced.delete(name);
    this.#names = names;
    this.#current = next;
    this.#catalogue = { json, gzip: gz, etag: `"${next.catalogue.sha256.slice(0, 16)}"` };
    this.metrics.catalogue = next.catalogue.sha256.slice(0, 16);
    this.metrics.areas = next.files.length;
    this.metrics.lastSwitchAt = new Date(now).toISOString();
  }

  /** Deletes replaced files after KEEP_REPLACED_MS, and catalogues other than the current one. */
  async #dropExpired(): Promise<void> {
    try {
      const now = this.#now();
      for (const [name, at] of this.#replaced) {
        if (now - at <= KEEP_REPLACED_MS) continue;
        await rm(join(this.#dir, name), { force: true });
        this.#replaced.delete(name);
      }
      // The current catalogue, and the one current.json names if writing it failed since.
      const keep = new Set([this.#current ? catalogueName(this.#current.catalogue.sha256) : null, this.#recorded]);
      for (const name of await readdir(this.#dir)) {
        if (name.startsWith('catalogue-') && name.endsWith('.json') && !keep.has(name)) await rm(join(this.#dir, name), { force: true });
      }
    } catch (err) {
      this.#log.warn('replaced area files not deleted', { error: errorMessage(err) });
    }
  }
}

async function writeAtomic(path: string, body: Buffer): Promise<void> {
  const tmp = `${path}.${String(process.pid)}.tmp`;
  await writeFile(tmp, body);
  await rename(tmp, path);
}
