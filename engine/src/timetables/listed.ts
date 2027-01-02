/**
 * The third set of area files (server#113): public routes of Office
 * operators that chose to be listed in the rider app's search. Built here,
 * not by the gtfs service: Office data changes at any time, and a route that
 * is withdrawn must be gone within seconds.
 *
 * - Follows the catalog versions (live/hub.ts): `changed()` reads the
 *   operators whose timetable or places counter moved, and nothing else.
 *   The hub's regular reload covers a lost notification.
 * - A timetable that is over leaves the files although no row changes then:
 *   a timer reads its operator again at that moment (server#525).
 * - Only the current files are served: no replaced version, no copy on disk.
 *   A phone that asks for one just replaced gets a 404 and fetches the
 *   catalogue again.
 * - While the engine can't tell whether a route is still listed (the
 *   versions are too old, or a change it knows of could not be read for a
 *   minute, whether the read fails or hangs), nothing is served; after that
 *   not before the first good read.
 */
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { constants, gzip as gzipCb } from 'node:zlib';
import type { CatalogVersions } from '../live/types.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { ListedOperator } from '../store/listed.ts';
import type { AreaFile, Catalogue } from './areas.ts';
import { buildListedAreas } from './listed-build.ts';

const gzip = promisify(gzipCb);
const RETRY_MS = 5000;
const MAX_BEHIND_MS = 60_000;
/** A read that never answers (a dead connection); the database ends a slow one before that (store/listed.ts). */
const LOAD_TIMEOUT_MS = 45_000;
/** A timetable that is over by our clock and not yet by the database's: looked at again after this time. */
const MIN_END_WAIT_MS = 60_000;
/** Longer waits are cut in pieces: a timer holds at most 24.8 days. */
const MAX_END_WAIT_MS = 86_400_000;

export interface ListedAreasDeps {
  /** Listed operators among these ids (null: all). */
  load(operatorIds: readonly string[] | null): Promise<ListedOperator[]>;
  /** The catalog versions by operator; null while they are missing or too old. */
  versions(): ReadonlyMap<string, CatalogVersions> | null;
  /** Since when a change of the versions is known but not loaded (LiveHub.versionsBehindSince). */
  versionsBehindSince?(): Date | null;
  /** The files are at most this long without a good look at the versions. */
  maxAgeMs?: number;
  log: Logger;
  retryMs?: number;
  loadTimeoutMs?: number;
  minEndWaitMs?: number;
  now?: () => number;
}

export interface ListedAreasMetrics {
  /** The catalogue's version (its ETag), null before the first. */
  catalogue: string | null;
  areas: number;
  operators: number;
  failures: number;
  lastSwitchAt: string | null;
}

const keyOf = (v: CatalogVersions): string => `${String(v.timetable)}/${String(v.places)}`;
const keysOf = (versions: ReadonlyMap<string, CatalogVersions>): Map<string, string> => new Map([...versions].map(([id, v]) => [id, keyOf(v)]));
/** The operators whose counters differ. */
const differing = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): string[] =>
  [...new Set([...a.keys(), ...b.keys()])].filter((id) => a.get(id) !== b.get(id));

export class ListedAreas {
  readonly #deps: ListedAreasDeps;
  /** The counters each operator was last read at; null before the first load. */
  #seen: Map<string, string> | null = null;
  readonly #operators = new Map<string, ListedOperator>();
  /** `#operators` changed and the files were not built from it yet. */
  #unbuilt = false;
  #files = new Map<string, AreaFile>();
  #catalogue: Catalogue | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #retry: NodeJS.Timeout | undefined;
  /** Runs when the next timetable is over. */
  #end: NodeJS.Timeout | undefined;
  #stopped = false;
  /** Since when an operator's change is known and not in the files. */
  #behindSince: number | null = null;
  /** The counters that the running read is for. */
  #reading: Map<string, string> | null = null;
  /** Since when a change is known that came during a read, so that read may not have it. */
  #queuedSince: number | null = null;
  /** The last time the files were brought up to date (or were). */
  #currentAt = -Infinity;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  readonly metrics: ListedAreasMetrics = { catalogue: null, areas: 0, operators: 0, failures: 0, lastSwitchAt: null };

  constructor(deps: ListedAreasDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  get loaded(): boolean {
    const now = this.#now();
    const since = Math.min(this.#behindSince ?? Infinity, this.#queuedSince ?? Infinity, this.#deps.versionsBehindSince?.()?.getTime() ?? Infinity);
    return this.#catalogue !== null && now - since <= MAX_BEHIND_MS && now - this.#currentAt <= (this.#deps.maxAgeMs ?? Infinity) && this.#deps.versions() !== null;
  }

  catalogue(): Catalogue | null {
    return this.loaded ? this.#catalogue : null;
  }

  file(id: string, version: string): Promise<AreaFile | null> {
    const file = this.loaded ? this.#files.get(id) : undefined;
    return Promise.resolve(file?.version === version ? file : null);
  }

  /** Called when the catalogue changed. */
  onChange(l: () => void): () => void {
    this.#listeners.add(l);
    return () => { this.#listeners.delete(l); };
  }

  /** The catalog versions were loaded: reads what moved. Never rejects; a failure is tried again. Concurrent calls share the run, which then looks once more. */
  changed(): Promise<void> {
    this.#again = true;
    if (this.#running && this.#reading) {
      const versions = this.#deps.versions();
      if (versions && differing(keysOf(versions), this.#reading).length > 0) this.#queuedSince ??= this.#now();
    }
    this.#running ??= this.#run();
    return this.#running;
  }

  async #run(): Promise<void> {
    try {
      while (this.#again && !this.#stopped) {
        this.#again = false;
        try {
          await this.#update();
        } catch (err) {
          this.metrics.failures++;
          this.#deps.log.error('listed area files not updated', { error: errorMessage(err) });
          clearTimeout(this.#retry);
          this.#retry = setTimeout(() => { void this.changed(); }, this.#deps.retryMs ?? RETRY_MS);
          this.#retry.unref();
          return;
        }
      }
    } finally {
      // In the same step as the last look at #again: a call right after it must start a new run, not join this one.
      this.#running = null;
    }
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    clearTimeout(this.#end);
  }

  async #update(): Promise<void> {
    const versions = this.#deps.versions();
    if (versions === null) return;
    const lookedAt = this.#now();
    // Taken before the read: a change that comes during it is read again.
    const now = keysOf(versions);
    this.#reading = now;
    const seen = this.#seen;
    const changed = seen === null ? null : differing(now, seen);
    const ended = [...this.#operators.values()].filter((o) => o.shownUntil <= lookedAt).map((o) => o.id);
    const moved = changed && [...new Set([...changed, ...ended])];
    if (moved?.length !== 0) {
      // Not for an ended timetable alone: that withdraws nothing, so the files stay for up to maxAgeMs while it can't be read.
      if (changed?.length !== 0) this.#behindSince ??= this.#queuedSince ?? lookedAt;
      this.#queuedSince = null;
      const read = await this.#load(moved);
      // Most changes are of operators that are not listed: nothing to build.
      if (moved === null || read.length > 0 || moved.some((id) => this.#operators.has(id)) || this.#unbuilt) {
        this.#unbuilt = true;
        for (const id of moved ?? [...this.#operators.keys()]) this.#operators.delete(id);
        for (const o of read) this.#operators.set(o.id, o);
        await this.#build();
        this.#unbuilt = false;
      }
      // Last: if building failed, they are read and built again.
      this.#seen = now;
    } else {
      this.#queuedSince = null;
    }
    this.#behindSince = null;
    this.#currentAt = lookedAt;
    this.#waitForEnd();
  }

  /** Looks again when the first timetable in the files is over. */
  #waitForEnd(): void {
    clearTimeout(this.#end);
    let first = Infinity;
    for (const o of this.#operators.values()) first = Math.min(first, o.shownUntil);
    if (first === Infinity || this.#stopped) return;
    const wait = Math.min(Math.max(first - this.#now(), this.#deps.minEndWaitMs ?? MIN_END_WAIT_MS), MAX_END_WAIT_MS);
    this.#end = setTimeout(() => { void this.changed(); }, wait);
    this.#end.unref();
  }

  async #load(ids: readonly string[] | null): Promise<ListedOperator[]> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error('reading the listed operators took too long')); }, this.#deps.loadTimeoutMs ?? LOAD_TIMEOUT_MS);
      timer.unref();
    });
    try {
      return await Promise.race([this.#deps.load(ids), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #build(): Promise<void> {
    const { areas, skipped } = buildListedAreas(this.#operators.values());
    const files = new Map<string, AreaFile>();
    const entries: object[] = [];
    for (const a of areas) {
      const old = this.#files.get(a.id);
      const file = old?.version === a.version ? old : { version: a.version, gzip: await gzip(a.json, { level: constants.Z_BEST_COMPRESSION }) };
      files.set(a.id, file);
      entries.push({ ...a.entry, bytes: file.gzip.length });
    }
    const json = JSON.stringify({ v: 1, areas: entries, provider: null });
    const version = createHash('sha256').update(json).digest('hex').slice(0, 16);
    if (version === this.metrics.catalogue) return;
    const catalogue = { json, gzip: await gzip(json, { level: constants.Z_BEST_COMPRESSION }), etag: `"${version}"` };
    this.#files = files;
    this.#catalogue = catalogue;
    Object.assign(this.metrics, { catalogue: version, areas: areas.length, operators: this.#operators.size - skipped.length, lastSwitchAt: new Date().toISOString() });
    this.#deps.log.info('listed area files switched', { catalogue: version, areas: areas.length, operators: this.metrics.operators, skipped: skipped.length });
    for (const l of this.#listeners) {
      try {
        l();
      } catch (err) {
        this.#deps.log.error('listed areas listener failed', { error: errorMessage(err) });
      }
    }
  }
}
