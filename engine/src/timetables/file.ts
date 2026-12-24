/**
 * The imported timetables as one read-only SQLite file (server#173), built
 * by the gtfs service (gtfs/README.md, "Timetable files"):
 *
 * - `sync()` reads `timetables/manifest.json`; when it names another build,
 *   streams that file into the data folder (never whole in memory), checks
 *   its size, sha256, schema version and `quick_check`, and opens it
 *   read-only. The old file is closed at once: node:sqlite queries are
 *   synchronous, so none is running.
 * - `open()` at start opens the last good file of the data folder, so a
 *   restart doesn't wait for the bucket. Without one the engine runs on
 *   (imported timetables are then missing) and says so in the log.
 *
 * A file that fails a check is never opened; the current one stays.
 *
 * The manifest also names the build's area files (server#173), which
 * `areas` and, for feeds only signed-in clients get (server#217),
 * `restrictedAreas` download and serve (areas.ts); they are synced on every check,
 * also when the build is the same, so a failed area download is retried.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { AreaFiles } from './areas.ts';
import type { TimetableSource } from './source.ts';
import type { Written } from './source.ts';
import { checkKey } from './source.ts';

/**
 * The schema versions this engine reads (gtfs/src/sqlite.ts SCHEMA_VERSION).
 * The gtfs service is updated separately, so a version that only adds to 7
 * stays readable next to it. Never one below 7: those files don't say which
 * feeds are only for signed-in clients (server#217).
 */
export const SCHEMA_VERSIONS: readonly number[] = [7];
export const MANIFEST_KEY = 'timetables/manifest.json';
const CURRENT = 'current.json';

interface ManifestHead {
  v: 1;
  schema: number;
  build: string;
  file: string;
  bytes: number;
  sha256: string;
  areas?: unknown;
  restrictedAreas?: unknown;
}

/** An area entry of any format version; what this engine reads of it is areas.ts's business. */
const hasVersion = (a: unknown): boolean => typeof (a as { v?: unknown } | null | undefined)?.v === 'number';

interface Current {
  build: string;
  file: string;
  sha256: string;
}

export interface TimetableFileMetrics {
  build: string | null;
  bytes: number;
  syncs: number;
  downloads: number;
  failures: number;
  lastSyncAt: string | null;
}

const BUILD = /^[0-9a-f]{16}$/;

export class TimetableFile {
  readonly #source: TimetableSource;
  readonly #dir: string;
  readonly #log: Logger;
  readonly #areas: AreaFiles | null;
  readonly #restrictedAreas: AreaFiles | null;
  #db: DatabaseSync | null = null;
  #current: Current | null = null;
  #syncing: Promise<boolean> | null = null;
  /** The last manifest's `areas`, synced after the build (undefined: no manifest read yet). */
  #manifestAreas: { open: unknown; restricted: unknown } | undefined;
  #closed = false;
  readonly #listeners = new Set<() => void>();
  readonly metrics: TimetableFileMetrics = { build: null, bytes: 0, syncs: 0, downloads: 0, failures: 0, lastSyncAt: null };

  constructor(o: { source: TimetableSource; dataDir: string; log: Logger; areas?: AreaFiles; restrictedAreas?: AreaFiles }) {
    this.#source = o.source;
    this.#dir = o.dataDir;
    this.#log = o.log;
    this.#areas = o.areas ?? null;
    this.#restrictedAreas = o.restrictedAreas ?? null;
  }

  /** The open file, or null before the first good one. Don't keep it across awaits: it may be replaced. */
  get db(): DatabaseSync | null {
    return this.#db;
  }

  get build(): string | null {
    return this.#current?.build ?? null;
  }

  /** Called after another build was opened. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Opens the last good file of the data folder, if there is one. */
  async open(): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    await this.#dropTemp();
    await this.#areas?.open();
    await this.#restrictedAreas?.open();
    let current: Current;
    try {
      current = JSON.parse(await readFile(join(this.#dir, CURRENT), 'utf8')) as Current;
    } catch {
      this.#log.warn('no timetable file yet: imported timetables are missing until the first sync');
      return;
    }
    try {
      if (!BUILD.test(current.build)) throw new Error('bad build id');
      const path = join(this.#dir, `${current.build}.sqlite`);
      // Hashed in chunks; its structure was checked when it was synced.
      const { bytes, sha256 } = await hashFile(path);
      if (sha256 !== current.sha256) throw new Error('sha256 does not match');
      this.#swap(openChecked(path, false), current, bytes);
      this.#log.info('timetable file opened', { build: current.build, bytes });
    } catch (err) {
      this.#log.warn('last timetable file not usable: waiting for the next sync', { error: errorMessage(err) });
    }
  }

  /** Checks the manifest and switches to a new build. True if it switched. Concurrent calls share one run. */
  sync(): Promise<boolean> {
    this.#syncing ??= this.#syncAll().finally(() => { this.#syncing = null; });
    return this.#syncing;
  }

  /** The build first, then the area files (a slow area download doesn't hold up a new timetable). */
  async #syncAll(): Promise<boolean> {
    this.#manifestAreas = undefined;
    const switched = await this.#sync();
    // Set by #sync; a method call, so TypeScript doesn't take the assignment above for its value.
    const named = this.#namedAreas();
    if (named && !this.#isClosed()) await this.#areas?.sync(named.open);
    if (named && !this.#isClosed()) await this.#restrictedAreas?.sync(named.restricted);
    return switched;
  }

  async #sync(): Promise<boolean> {
    this.metrics.syncs++;
    this.metrics.lastSyncAt = new Date().toISOString();
    try {
      const raw = await this.#source.get(MANIFEST_KEY);
      if (!raw) {
        this.#log.warn('no timetable manifest in the bucket');
        return false;
      }
      const m = JSON.parse(raw.toString('utf8')) as Partial<ManifestHead>;
      if (m.v !== 1 || typeof m.build !== 'string' || !BUILD.test(m.build) || typeof m.file !== 'string' || typeof m.bytes !== 'number' || typeof m.sha256 !== 'string') {
        throw new Error('manifest not readable');
      }
      // Synced after the build, also when it is kept: the area files have their own format version.
      // A manifest without `restrictedAreas` is from a gtfs service that knows no access: its
      // `areas` may hold feeds only for signed-in clients (server#217).
      if (hasVersion(m.restrictedAreas)) this.#manifestAreas = { open: m.areas ?? null, restricted: m.restrictedAreas };
      else this.#log.warn('manifest without restrictedAreas: kept the current area files', { build: m.build, schema: m.schema });
      if (m.schema === undefined || !SCHEMA_VERSIONS.includes(m.schema)) {
        this.#log.warn('timetable build of another schema: kept the current one', { build: m.build, schema: m.schema });
        return false;
      }
      if (m.build === this.#current?.build || this.#closed) return false;
      const key = checkKey(m.file);
      const path = join(this.#dir, `${m.build}.sqlite`);
      const tmp = `${path}.${String(process.pid)}.tmp`;
      let db: DatabaseSync;
      let bytes: number;
      try {
        const written = await this.#source.download(key, tmp, m.bytes);
        if (!written) throw new Error(`build ${m.build} named in the manifest is missing`);
        if (written.bytes !== m.bytes || written.sha256 !== m.sha256) throw new Error(`build ${m.build}: size or sha256 does not match the manifest`);
        bytes = written.bytes;
        this.metrics.downloads++;
        openChecked(tmp, true).close();
        if (this.#isClosed()) throw new Error('closed during the download');
        await rename(tmp, path);
        db = openChecked(path, false);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      const current: Current = { build: m.build, file: m.file, sha256: m.sha256 };
      if (!this.#swap(db, current, bytes)) return false;
      this.#log.info('timetable file switched', { build: m.build, bytes });
      // Listeners first: the new file is open whatever happens to the bookkeeping below.
      for (const l of this.#listeners) {
        try {
          l();
        } catch (err) {
          this.#log.error('timetable file listener failed', { error: errorMessage(err) });
        }
      }
      try {
        await writeFile(join(this.#dir, `${CURRENT}.tmp`), JSON.stringify(current));
        await rename(join(this.#dir, `${CURRENT}.tmp`), join(this.#dir, CURRENT));
        await this.#dropOthers(m.build);
      } catch (err) {
        this.#log.warn('timetable file in use, but not recorded for the next start', { error: errorMessage(err), build: m.build });
      }
      return true;
    } catch (err) {
      this.metrics.failures++;
      this.#log.error('timetable sync failed: kept the current file', { error: errorMessage(err), build: this.#current?.build ?? null });
      return false;
    }
  }

  /** False (and `db` closed) once close() was called. */
  #swap(db: DatabaseSync, current: Current, bytes: number): boolean {
    if (this.#closed) {
      db.close();
      return false;
    }
    const old = this.#db;
    this.#db = db;
    this.#current = current;
    this.metrics.build = current.build;
    this.metrics.bytes = bytes;
    old?.close();
    return true;
  }

  /** Removes other builds and leftovers from the data folder (one file is kept: the open one). */
  async #dropOthers(keep: string): Promise<void> {
    for (const name of await readdir(this.#dir)) {
      if ((name.endsWith('.sqlite') && name !== `${keep}.sqlite`) || name.endsWith('.tmp')) await rm(join(this.#dir, name), { force: true });
    }
  }

  /** Downloads a crash left behind. */
  async #dropTemp(): Promise<void> {
    for (const name of await readdir(this.#dir)) {
      if (name.endsWith('.tmp')) await rm(join(this.#dir, name), { force: true });
    }
  }

  #namedAreas(): { open: unknown; restricted: unknown } | undefined {
    return this.#manifestAreas;
  }

  /** A method, not the field: close() may run while a download is awaited. */
  #isClosed(): boolean {
    return this.#closed;
  }

  /** Closes the file; a sync still running then opens nothing. */
  close(): void {
    this.#closed = true;
    this.#db?.close();
    this.#db = null;
  }
}

async function hashFile(path: string): Promise<Written> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += (chunk as Buffer).length;
    hash.update(chunk as Buffer);
  }
  return { bytes, sha256: hash.digest('hex') };
}

/**
 * Opens a file read-only and checks it is a timetable build this engine
 * reads; `quickCheck` also checks its structure (once per download: it
 * reads the whole file).
 */
function openChecked(path: string, quickCheck: boolean): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    const { user_version: version } = db.prepare('pragma user_version').get() as { user_version: number };
    if (!SCHEMA_VERSIONS.includes(version)) throw new Error(`schema ${String(version)}, expected ${SCHEMA_VERSIONS.join(' or ')}`);
    if (quickCheck) {
      const ok = db.prepare('pragma quick_check').get() as { quick_check: string };
      if (ok.quick_check !== 'ok') throw new Error(`quick_check: ${ok.quick_check}`);
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
