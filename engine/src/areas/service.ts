/**
 * The area files in memory (server#95, docs/area-files.md): rebuilt when an
 * imported operator's version changed, served without database reads.
 *
 * `refresh()` asks the loader for the imported rows (ImportedRows: one short
 * row while nothing changed) and rebuilds only when they changed. Each area
 * keeps its current and its previous file, so a catalogue cached at the edge
 * for a few minutes still points to a file that answers.
 */
import { promisify } from 'node:util';
import { gzip as gzipCb, constants } from 'node:zlib';
import type { Logger } from '../log.ts';
import type { AreaOperatorRows } from '../store/areas.ts';
import { buildAreas, catalogueJson, versionOf } from './build.ts';

const gzip = promisify(gzipCb);

export interface AreaRowsLoader {
  /** The imported operators' area rows, and a number that changes whenever they do. */
  (): Promise<{ rows: ReadonlyMap<string, AreaOperatorRows>; generation: number }>;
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

export class AreaFiles {
  readonly #load: AreaRowsLoader;
  readonly #log: Logger;
  #generation = -1;
  #refreshing: Promise<void> | null = null;
  #catalogue: Catalogue | null = null;
  /** Per area: its files by version (current and previous). */
  #files = new Map<string, Map<string, AreaFile>>();
  /** Per area: the version the catalogue names. */
  #currentVersion = new Map<string, string>();
  readonly metrics = { builds: 0, lastBuiltAt: null as string | null };

  constructor(o: { load: AreaRowsLoader; log: Logger }) {
    this.#load = o.load;
    this.#log = o.log;
  }

  /** Built at least once (until then the endpoints answer 503). */
  get loaded(): boolean {
    return this.#catalogue !== null;
  }

  catalogue(): Catalogue | null {
    return this.#catalogue;
  }

  file(areaId: string, version: string): AreaFile | null {
    return this.#files.get(areaId)?.get(version) ?? null;
  }

  /** Loads changed rows and rebuilds if anything changed. Concurrent calls share one run. */
  refresh(): Promise<void> {
    this.#refreshing ??= this.#refresh().finally(() => { this.#refreshing = null; });
    return this.#refreshing;
  }

  async #refresh(): Promise<void> {
    const { rows, generation } = await this.#load();
    if (generation === this.#generation && this.#catalogue) return;
    const started = Date.now();
    const built = buildAreas(rows.values());
    const areas = await Promise.all(built.areas.map(async (a) => {
      const current = this.#files.get(a.id)?.get(a.version);
      const gz = current?.gzip ?? await gzip(a.json, { level: constants.Z_BEST_COMPRESSION });
      return { ...a, gzip: gz, bytes: gz.length };
    }));
    const files = new Map<string, Map<string, AreaFile>>();
    for (const a of areas) {
      const previous = this.#currentVersion.get(a.id);
      const old = this.#files.get(a.id);
      // Unchanged: keep both files. Changed: the new one, and the one the
      // catalogue named until now (catalogues cached at the edge still point to it).
      if (previous === a.version && old) { files.set(a.id, old); continue; }
      const versions = new Map<string, AreaFile>([[a.version, { version: a.version, gzip: a.gzip }]]);
      const prevFile = previous === undefined ? undefined : old?.get(previous);
      if (previous !== undefined && prevFile) versions.set(previous, prevFile);
      files.set(a.id, versions);
    }
    const json = catalogueJson(areas, built.provider);
    this.#files = files;
    this.#currentVersion = new Map(areas.map((a) => [a.id, a.version]));
    this.#catalogue = { json, gzip: await gzip(json, { level: constants.Z_BEST_COMPRESSION }), etag: `"${versionOf(json)}"` };
    this.#generation = generation;
    this.metrics.builds++;
    this.metrics.lastBuiltAt = new Date().toISOString();
    this.#log.info('area files built', {
      areas: areas.map((a) => `${a.id}:${a.version}:${a.bytes}`).join(','),
      skipped: built.skipped.length,
      ms: Date.now() - started,
    });
    for (const s of built.skipped) this.#log.debug('operator not in the area files', { operatorId: s.operatorId, reason: s.reason });
  }
}
