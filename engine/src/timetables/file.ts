/**
 * The imported timetables as one read-only SQLite file (server#173), built
 * by the gtfs service (gtfs/README.md, "Timetable files"):
 *
 * - `sync()` reads `timetables/manifest.json`; when it names another build,
 *   downloads that file, checks its size, sha256 and schema version, moves
 *   it into the data folder and opens it read-only. The old file is closed
 *   at once: node:sqlite queries are synchronous, so none is running.
 * - `open()` at start opens the last good file of the data folder, so a
 *   restart doesn't wait for the bucket. Without one the engine runs on
 *   (imported timetables are then missing) and says so in the log.
 *
 * A file that fails a check is never opened; the current one stays.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { TimetableSource } from './source.ts';
import { checkKey } from './source.ts';

/** The schema version this engine reads (gtfs/src/sqlite.ts SCHEMA_VERSION). */
export const SCHEMA_VERSION = 1;
export const MANIFEST_KEY = 'timetables/manifest.json';
const CURRENT = 'current.json';

interface ManifestHead {
  v: 1;
  schema: number;
  build: string;
  file: string;
  bytes: number;
  sha256: string;
}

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
  #db: DatabaseSync | null = null;
  #current: Current | null = null;
  #syncing: Promise<boolean> | null = null;
  readonly #listeners = new Set<() => void>();
  readonly metrics: TimetableFileMetrics = { build: null, bytes: 0, syncs: 0, downloads: 0, failures: 0, lastSyncAt: null };

  constructor(o: { source: TimetableSource; dataDir: string; log: Logger }) {
    this.#source = o.source;
    this.#dir = o.dataDir;
    this.#log = o.log;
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
      const body = await readFile(path);
      if (sha256(body) !== current.sha256) throw new Error('sha256 does not match');
      this.#swap(openChecked(path), current, body.length);
      this.#log.info('timetable file opened', { build: current.build, bytes: body.length });
    } catch (err) {
      this.#log.warn('last timetable file not usable: waiting for the next sync', { error: errorMessage(err) });
    }
  }

  /** Checks the manifest and switches to a new build. True if it switched. Concurrent calls share one run. */
  sync(): Promise<boolean> {
    this.#syncing ??= this.#sync().finally(() => { this.#syncing = null; });
    return this.#syncing;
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
      if (m.v !== 1 || typeof m.build !== 'string' || !BUILD.test(m.build) || typeof m.file !== 'string' || typeof m.sha256 !== 'string') {
        throw new Error('manifest not readable');
      }
      if (m.schema !== SCHEMA_VERSION) {
        this.#log.warn('timetable build of another schema: kept the current one', { build: m.build, schema: m.schema });
        return false;
      }
      if (m.build === this.#current?.build) return false;
      const body = await this.#source.get(checkKey(m.file));
      if (!body) throw new Error(`build ${m.build} named in the manifest is missing`);
      if (body.length !== m.bytes || sha256(body) !== m.sha256) throw new Error(`build ${m.build}: size or sha256 does not match the manifest`);
      this.metrics.downloads++;
      const path = join(this.#dir, `${m.build}.sqlite`);
      const tmp = `${path}.${String(process.pid)}.tmp`;
      await writeFile(tmp, body);
      let db: DatabaseSync;
      try {
        db = openChecked(tmp);
        db.close();
        await rename(tmp, path);
        db = openChecked(path);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      const current: Current = { build: m.build, file: m.file, sha256: m.sha256 };
      this.#swap(db, current, body.length);
      await writeFile(join(this.#dir, `${CURRENT}.tmp`), JSON.stringify(current));
      await rename(join(this.#dir, `${CURRENT}.tmp`), join(this.#dir, CURRENT));
      await this.#dropOthers(m.build);
      this.#log.info('timetable file switched', { build: m.build, bytes: body.length });
      for (const l of this.#listeners) {
        try {
          l();
        } catch (err) {
          this.#log.error('timetable file listener failed', { error: errorMessage(err) });
        }
      }
      return true;
    } catch (err) {
      this.metrics.failures++;
      this.#log.error('timetable sync failed: kept the current file', { error: errorMessage(err), build: this.#current?.build ?? null });
      return false;
    }
  }

  #swap(db: DatabaseSync, current: Current, bytes: number): void {
    const old = this.#db;
    this.#db = db;
    this.#current = current;
    this.metrics.build = current.build;
    this.metrics.bytes = bytes;
    old?.close();
  }

  /** Removes other builds from the data folder (one file is kept: the open one). */
  async #dropOthers(keep: string): Promise<void> {
    for (const name of await readdir(this.#dir)) {
      if (name.endsWith('.sqlite') && name !== `${keep}.sqlite`) await rm(join(this.#dir, name), { force: true });
    }
  }

  close(): void {
    this.#db?.close();
    this.#db = null;
  }
}

function sha256(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/** Opens a file read-only and checks it is a timetable build this engine reads. */
function openChecked(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    const { user_version: version } = db.prepare('pragma user_version').get() as { user_version: number };
    if (version !== SCHEMA_VERSION) throw new Error(`schema ${String(version)}, expected ${String(SCHEMA_VERSION)}`);
    const ok = db.prepare('pragma quick_check').get() as { quick_check: string };
    if (ok.quick_check !== 'ok') throw new Error(`quick_check: ${ok.quick_check}`);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
