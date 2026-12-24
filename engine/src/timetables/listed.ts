/**
 * The third set of area files (server#113): public routes of Office
 * operators that chose to be listed in the rider app's search. Built here,
 * not by the gtfs service: Office data changes at any time, and a route that
 * is withdrawn must be gone within seconds.
 *
 * - Follows the catalog versions (live/hub.ts): `changed()` reads the
 *   operators whose timetable or places counter moved, and nothing else.
 *   The hub's regular reload covers a lost notification.
 * - Only the current files are served: no replaced version, no copy on disk.
 *   A phone that asks for one just replaced gets a 404 and fetches the
 *   catalogue again.
 * - While the engine can't tell whether a route is still listed (the
 *   versions are too old, or a change could not be read for a minute),
 *   nothing is served.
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
const MAX_FAILING_MS = 60_000;

export interface ListedAreasDeps {
  /** Listed operators among these ids (null: all). */
  load(operatorIds: readonly string[] | null): Promise<ListedOperator[]>;
  /** The catalog versions by operator; null while they are missing or too old. */
  versions(): ReadonlyMap<string, CatalogVersions> | null;
  log: Logger;
  retryMs?: number;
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

export class ListedAreas {
  readonly #deps: ListedAreasDeps;
  /** The counters each operator was last read at; null before the first load. */
  #seen: Map<string, string> | null = null;
  readonly #operators = new Map<string, ListedOperator>();
  #files = new Map<string, AreaFile>();
  #catalogue: Catalogue | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #retry: NodeJS.Timeout | undefined;
  #stopped = false;
  #failingSince: number | null = null;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  readonly metrics: ListedAreasMetrics = { catalogue: null, areas: 0, operators: 0, failures: 0, lastSwitchAt: null };

  constructor(deps: ListedAreasDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  get loaded(): boolean {
    const failing = this.#failingSince !== null && this.#now() - this.#failingSince > MAX_FAILING_MS;
    return this.#catalogue !== null && !failing && this.#deps.versions() !== null;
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
    this.#running ??= (async () => {
      while (this.#again && !this.#stopped) {
        this.#again = false;
        try {
          await this.#update();
          this.#failingSince = null;
        } catch (err) {
          this.metrics.failures++;
          this.#failingSince ??= this.#now();
          this.#deps.log.error('listed area files not updated', { error: errorMessage(err) });
          clearTimeout(this.#retry);
          this.#retry = setTimeout(() => { void this.changed(); }, this.#deps.retryMs ?? RETRY_MS);
          this.#retry.unref();
          return;
        }
      }
    })().finally(() => { this.#running = null; });
    return this.#running;
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
  }

  async #update(): Promise<void> {
    const versions = this.#deps.versions();
    if (versions === null) return;
    // Taken before the read: a change that comes during it is read again.
    const now = new Map([...versions].map(([id, v]) => [id, keyOf(v)]));
    const seen = this.#seen;
    const moved = seen === null ? null
      : [...new Set([...now.keys(), ...seen.keys()])].filter((id) => now.get(id) !== seen.get(id));
    if (moved?.length === 0) return;
    const read = await this.#deps.load(moved);
    for (const id of moved ?? [...this.#operators.keys()]) this.#operators.delete(id);
    for (const o of read) this.#operators.set(o.id, o);
    await this.#build();
    // Last: if building failed, they are read and built again.
    this.#seen = now;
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
