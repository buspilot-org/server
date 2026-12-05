/**
 * Timetable files in the bucket (server#172, step 2 of server#159), built
 * after each run, while Postgres is still written as before:
 *
 * 1. Every active version of a listed feed with a feed key gets its own file
 *    (sqlite.ts), built once from our copy of the zip and the Postgres ids of
 *    the rows the importer wrote. A check compares the two: rows of the file
 *    without a Postgres row (`missing`, never expected) and Postgres rows not
 *    in the file (`extra`: rows kept for a running trip until the next run).
 * 2. The files are merged into one build (merge.ts), named by a hash of what
 *    went in, so a run without changes builds nothing.
 *    What can change without a new feed version (operator and route slugs,
 *    names, visibility, public codes, slug history: extras.ts) is filled in
 *    here, from Postgres, and is part of that hash. Public codes by ref are
 *    issued when a feed's file is built (server#174).
 * 3. The area files of the rider app's search are built from the merged
 *    file (areas/publish.ts, server#173).
 * 4. Follows by ref whose stop, route or trip left are ended (follows.ts,
 *    server#174), before riders see the build.
 * 5. `timetables/manifest.json` names the build and its area files. Replaced
 *    builds and their area files stay for KEEP_BUILDS_MS, so a reader that
 *    has just read the manifest still finds them, then they are deleted.
 *
 * The engine reads the build and serves the area files (server#173).
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type postgres from 'postgres';
import { IMPORT_TIMEZONE, operatorName } from './apply.ts';
import { openFeed } from './feed.ts';
import { AREA_BUILD, AREA_FORMAT } from './areas/build.ts';
import type { ManifestAreas } from './areas/publish.ts';
import { areaKeys, publishAreas } from './areas/publish.ts';
import { extrasKey } from './extras.ts';
import { endRefFollows } from './follows.ts';
import { readPgExtras } from './extras-pg.ts';
import type { Logger } from './log.ts';
import { errorMessage } from './log.ts';
import { mergeFeedFiles } from './merge.ts';
import { refOf } from './refs.ts';
import { buildModel } from './model.ts';
import type { ImportModel } from './model.ts';
import type { PgIds, PgSlugs } from './sqlite.ts';
import { SCHEMA_VERSION, countRows, writeFeedFile } from './sqlite.ts';
import type { Storage } from './storage.ts';
import { checkKey, sha256Hex } from './storage.ts';

export const MANIFEST_KEY = 'timetables/manifest.json';
export const KEEP_BUILDS_MS = 3 * 24 * 3600_000;

/** What a version's `timetable_file` records. */
export interface FeedFileRecord {
  key: string;
  sha256: string;
  bytes: number;
  schema: number;
  check: { missing: number; extra: number };
  builtAt: string;
}

export interface Manifest {
  v: 1;
  schema: number;
  build: string;
  file: string;
  bytes: number;
  sha256: string;
  builtAt: string;
  feeds: { key: string; version: string; fileUid: string; prefId: number | null; file: string }[];
  /** The build's area files (server#173). */
  areas?: ManifestAreas;
  /** `areas`: the bucket keys of the replaced build's area files, deleted with it unless still named. */
  previous: { build: string; file: string; replacedAt: string; areas?: string[] }[];
}

export interface TimetableDeps {
  sql: postgres.Sql;
  storage: Storage;
  log: Logger;
  /** Where files are written while they are built (GTFS_WORK_DIR). */
  workDir: string;
  now?: () => Date;
  /** Only these feeds (gtfs_source ids), for tests against a shared database. */
  onlySources?: string[];
}

export interface TimetableSummary {
  feeds: number;
  feedFilesBuilt: number;
  feedFilesFailed: number;
  withoutKey: number;
  /** The new build, or null if nothing changed (or a feed failed). */
  build: string | null;
}

interface ActiveFeed {
  source_id: string;
  organization_id: string;
  feed_id: string;
  feed_name: string | null;
  pref_id: number | null;
  operator_id: string;
  feed_key: string | null;
  version_id: string;
  file_uid: string;
  storage_key: string | null;
  timetable_file: FeedFileRecord | null;
  attribution: Record<string, unknown>;
}

const hex16 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

export async function buildTimetables(deps: TimetableDeps): Promise<TimetableSummary> {
  const { sql, log } = deps;
  const now = deps.now ?? (() => new Date());
  // The feeds riders see: listed, imported, with an active version (as public.gtfs_attribution).
  const feeds = await sql<ActiveFeed[]>`
    select s.id as source_id, s.organization_id, s.feed_id, s.feed_name, s.pref_id, s.operator_id, s.feed_key,
           v.id as version_id, v.file_uid, v.storage_key, v.timetable_file,
           jsonb_build_object(
             'publisher_name', s.organization_name, 'publisher_url', s.organization_url,
             'feed_name', s.feed_name, 'feed_page_url', s.feed_page_url,
             'licence_id', s.licence_id, 'licence_url', s.licence_url,
             'as_of', coalesce(v.last_updated_at, v.published_at, v.fetched_at),
             'timetable_starts_on', v.starts_on, 'timetable_ends_on', v.ends_on,
             'publisher_has_realtime', coalesce(s.realtime ? 'vehicle_position_url' or s.realtime ? 'trip_update_url', false),
             'provider', s.provider,
             -- The repository's own attribution, as in the view.
             'provider_name', '{"ja": "GTFSデータリポジトリ", "en": "GTFS data repository"}'::jsonb,
             'provider_url', 'https://gtfs-data.jp/', 'provider_licence_id', 'CC BY 4.0') as attribution
      from public.gtfs_source s
      join public.operator o on o.id = s.operator_id and o.source = 'import'
      join public.gtfs_source_version v on v.source_id = s.id and v.status = 'active'
     where s.status not in ('excluded', 'gone')
       and (${deps.onlySources ?? null}::uuid[] is null or s.id = any(${deps.onlySources ?? null}::uuid[]))
     order by s.feed_key, s.id`;
  const summary: TimetableSummary = { feeds: 0, feedFilesBuilt: 0, feedFilesFailed: 0, withoutKey: 0, build: null };
  await mkdir(deps.workDir, { recursive: true });
  const work = await mkdtemp(join(deps.workDir, 'timetables-'));
  try {
    const ready: (ActiveFeed & { timetable_file: FeedFileRecord; feed_key: string })[] = [];
    for (const f of feeds) {
      const name = `${f.organization_id}/${f.feed_id}`;
      if (f.feed_key === null) {
        summary.withoutKey++;
        log.warn('feed left out of the timetable files: no feed key', { feed: name });
        continue;
      }
      summary.feeds++;
      let record = f.timetable_file;
      if (record?.schema !== SCHEMA_VERSION) {
        try {
          record = await buildFeedFile(deps, f, f.feed_key, work, now());
          summary.feedFilesBuilt++;
        } catch (err) {
          summary.feedFilesFailed++;
          log.error('timetable file not built', { feed: name, error: errorMessage(err) });
          continue;
        }
      }
      ready.push({ ...f, feed_key: f.feed_key, timetable_file: record });
    }
    // A merged build without a feed that has a file would drop its timetable: keep the current one.
    if (summary.feedFilesFailed > 0) return summary;

    const operatorIds = ready.map((f) => f.operator_id);
    const extras = await readPgExtras(sql, operatorIds);
    const buildId = (): string => hex16(JSON.stringify([
      SCHEMA_VERSION,
      ready.map((f) => ({ key: f.feed_key, file: f.timetable_file.sha256, prefId: f.pref_id, attribution: f.attribution })),
      extrasKey(extras),
      AREA_FORMAT, AREA_BUILD,
    ]));
    const manifest = await readManifest(deps.storage);
    if (manifest?.build === buildId()) {
      await dropOldBuilds(deps, manifest, now());
      return summary;
    }

    const started = Date.now();
    const local: { path: string; attribution: unknown; prefId: number | null }[] = [];
    for (const [i, f] of ready.entries()) {
      let body = await deps.storage.get(f.timetable_file.key);
      if (!body || sha256Hex(body) !== f.timetable_file.sha256) {
        // Recorded but gone or changed in the bucket: build it again (its sha, and so the build id, may change).
        log.warn('timetable file missing in the bucket: built again', { feed: `${f.organization_id}/${f.feed_id}`, file: f.timetable_file.key });
        try {
          f.timetable_file = await buildFeedFile(deps, f, f.feed_key, work, now());
          summary.feedFilesBuilt++;
          body = await deps.storage.get(f.timetable_file.key);
          if (!body) throw new Error(`${f.timetable_file.key} not readable after writing it`);
        } catch (err) {
          summary.feedFilesFailed++;
          log.error('timetable file not built', { feed: `${f.organization_id}/${f.feed_id}`, error: errorMessage(err) });
          return summary;
        }
      }
      const path = join(work, `feed-${String(i)}.sqlite`);
      await writeFile(path, body);
      local.push({ path, attribution: f.attribution, prefId: f.pref_id });
    }
    const build = buildId();
    const builtAt = now().toISOString();
    const mergedPath = join(work, 'merged.sqlite');
    mergeFeedFiles(mergedPath, local, { build, built_at: builtAt, schema: String(SCHEMA_VERSION), feeds: String(ready.length) }, extras);
    const merged = await readFile(mergedPath);
    const file = checkKey(`timetables/builds/${build}.sqlite`);
    const sha = sha256Hex(merged);
    await deps.storage.put(file, merged, sha);
    const areas = await publishAreas({ path: mergedPath, storage: deps.storage, log });
    // Before the manifest: riders never see a build whose follows are still to end. If writing the
    // manifest fails, the next run publishes the same build (the follows are already ended).
    await endRefFollows(deps, mergedPath, ready.map((f) => f.feed_key), new Map((manifest?.feeds ?? []).map((f) => [f.key, f.file])), work);
    const next: Manifest = {
      v: 1, schema: SCHEMA_VERSION, build, file, bytes: merged.length, sha256: sha, builtAt,
      feeds: ready.map((f) => ({ key: f.feed_key, version: f.version_id, fileUid: f.file_uid, prefId: f.pref_id, file: f.timetable_file.key })),
      areas,
      previous: replacedBuilds(manifest, file, builtAt),
    };
    await writeManifest(deps.storage, next);
    summary.build = build;
    const db = new DatabaseSync(mergedPath, { readOnly: true });
    let counts: Record<string, number>;
    try {
      counts = countRows(db);
    } finally {
      db.close();
    }
    log.info('timetable build published', { build, feeds: ready.length, bytes: merged.length, ms: Date.now() - started, ...counts });
    await dropOldBuilds(deps, next, now());
    return summary;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * The builds a new manifest lists as replaced: the one it replaces, then the
 * earlier ones, each file once (its latest replacement) and never the new
 * file itself, so a build id that comes back isn't deleted under readers.
 */
export function replacedBuilds(manifest: Manifest | null, file: string, at: string): Manifest['previous'] {
  if (!manifest) return [];
  const out: Manifest['previous'] = [];
  const replaced: Manifest['previous'][number] = { build: manifest.build, file: manifest.file, replacedAt: at };
  if (manifest.areas) replaced.areas = areaKeys(manifest.areas);
  for (const p of [replaced, ...manifest.previous]) {
    if (p.file !== file && !out.some((q) => q.file === p.file)) out.push(p);
  }
  return out;
}

async function buildFeedFile(deps: TimetableDeps, f: ActiveFeed, feedKey: string, work: string, now: Date): Promise<FeedFileRecord> {
  if (!f.storage_key) throw new Error('the active version has no copy');
  const zip = await deps.storage.get(f.storage_key);
  if (!zip) throw new Error(`our copy ${f.storage_key} is missing`);
  // The same model the importer applied: buildModel is pure.
  const model = buildModel(openFeed(zip));
  const pg = await readPgIds(deps.sql, f.operator_id);
  const check = compare(model, pg);
  const name = `${f.organization_id}/${f.feed_id}`;
  if (check.missing > 0) deps.log.warn('timetable file has rows Postgres lacks', { feed: name, missing: check.missing });
  const path = join(work, `${f.version_id}.sqlite`);
  writeFeedFile(path, {
    key: feedKey, organizationId: f.organization_id, feedId: f.feed_id, prefId: f.pref_id, versionId: f.version_id,
    fileUid: f.file_uid, name: operatorName(model, { feedName: f.feed_name, organizationId: f.organization_id, feedId: f.feed_id }),
    timezone: IMPORT_TIMEZONE,
    operatorPgId: f.operator_id,
  }, model, pg.ids, pg.slugs);
  const body = await readFile(path);
  await rm(path, { force: true });
  const sha256 = sha256Hex(body);
  const key = checkKey(`timetables/feeds/${feedKey}/${sha256.slice(0, 16)}.sqlite`);
  await deps.storage.put(key, body, sha256);
  // Codes by ref of its routes and of the stops on them; codes whose target left are marked gone (server#174).
  const routeRefs = model.routes.map((r) => refOf(feedKey, r.gtfsId));
  const stopRefs = [...new Set(model.patterns.flatMap((p) => p.stops.map((s) => s.stopGtfsId)))].map((id) => refOf(feedKey, id));
  // A failure doesn't hold the timetable back: the codes are synced again with the feed's next file.
  try {
    const [codes] = await deps.sql<{ issued: number; revived: number; gone: number }[]>`
      select * from private.sync_public_codes_of_feed(${feedKey}, ${routeRefs}::text[], ${stopRefs}::text[])`;
    if (codes && codes.issued + codes.revived + codes.gone > 0) deps.log.info('public codes by ref', { feed: name, ...codes });
  } catch (err) {
    deps.log.error('public codes by ref not synced', { feed: name, error: errorMessage(err) });
  }
  const record: FeedFileRecord = { key, sha256, bytes: body.length, schema: SCHEMA_VERSION, check, builtAt: now.toISOString() };
  // Only if the version is still active: a run that applied a newer one meanwhile builds its own.
  await deps.sql`
    update public.gtfs_source_version set timetable_file = ${deps.sql.json(record)}
     where id = ${f.version_id} and status = 'active'`;
  deps.log.info('timetable file built', { feed: name, bytes: body.length, extra: check.extra, missing: check.missing });
  return record;
}

/** Postgres ids of an imported operator's rows, by GTFS id (pattern: import key). */
export async function readPgIds(sql: postgres.Sql, operatorId: string): Promise<{ ids: PgIds; slugs: PgSlugs; counts: Record<keyof PgIds, number> }> {
  const [routes, stops, shapes, calendars, patterns, trips] = await Promise.all([
    sql<{ k: string; id: string }[]>`select gtfs_id as k, id from public.route where operator_id = ${operatorId} and gtfs_id is not null`,
    sql<{ k: string; id: string; slug: string }[]>`select gtfs_id as k, id, slug from public.stop where operator_id = ${operatorId} and gtfs_id is not null`,
    sql<{ k: string; id: string }[]>`select gtfs_id as k, id from public.shape where operator_id = ${operatorId} and gtfs_id is not null`,
    sql<{ k: string; id: string }[]>`select gtfs_id as k, id from public.service_calendar where operator_id = ${operatorId} and gtfs_id is not null`,
    sql<{ k: string; id: string }[]>`select import_key as k, id from public.trip_pattern where operator_id = ${operatorId} and import_key is not null`,
    sql<{ k: string; id: string }[]>`select gtfs_id as k, id from public.trip where operator_id = ${operatorId} and gtfs_id is not null`,
  ]);
  const byKey = (rows: { k: string; id: string }[]) => new Map(rows.map((r) => [r.k, r.id]));
  const ids: PgIds = {
    routes: byKey(routes), stops: byKey(stops), shapes: byKey(shapes), calendars: byKey(calendars), patterns: byKey(patterns), trips: byKey(trips),
  };
  return {
    ids,
    slugs: { stops: new Map(stops.map((s) => [s.k, s.slug])) },
    counts: { routes: routes.length, stops: stops.length, shapes: shapes.length, calendars: calendars.length, patterns: patterns.length, trips: trips.length },
  };
}

/** Rows of the model without a Postgres row, and Postgres rows not in the model. */
export function compare(model: ImportModel, pg: Pick<Awaited<ReturnType<typeof readPgIds>>, 'ids' | 'counts'>): { missing: number; extra: number } {
  const lists: [keyof PgIds, string[]][] = [
    ['routes', model.routes.map((r) => r.gtfsId)],
    ['stops', model.stops.map((s) => s.gtfsId)],
    ['shapes', model.shapes.map((s) => s.gtfsId)],
    ['calendars', model.calendars.map((c) => c.gtfsId)],
    ['patterns', model.patterns.map((p) => p.key)],
    ['trips', model.trips.map((t) => t.gtfsId)],
  ];
  let missing = 0;
  let extra = 0;
  for (const [table, keys] of lists) {
    const have = pg.ids[table];
    const found = keys.filter((k) => have.has(k)).length;
    missing += keys.length - found;
    extra += pg.counts[table] - found;
  }
  return { missing, extra };
}

export async function readManifest(storage: Storage): Promise<Manifest | null> {
  const body = await storage.get(MANIFEST_KEY);
  if (!body) return null;
  const m = JSON.parse(body.toString('utf8')) as Partial<Manifest> | null;
  // Another format (a later schema's manifest): built again as this one.
  return m?.v === 1 ? (m as Manifest) : null;
}

async function writeManifest(storage: Storage, m: Manifest): Promise<void> {
  const body = Buffer.from(`${JSON.stringify(m, null, 2)}\n`);
  await storage.put(MANIFEST_KEY, body, sha256Hex(body));
}

/** Deletes builds replaced more than KEEP_BUILDS_MS ago, and forgets them. */
async function dropOldBuilds(deps: TimetableDeps, m: Manifest, now: Date): Promise<void> {
  try {
    await dropOld(deps, m, now);
  } catch (err) {
    // The build is published; old files stay until the next run.
    deps.log.warn('old timetable builds not deleted', { error: errorMessage(err) });
  }
}

async function dropOld(deps: TimetableDeps, m: Manifest, now: Date): Promise<void> {
  const old = m.previous.filter((p) => now.getTime() - Date.parse(p.replacedAt) > KEEP_BUILDS_MS && p.file !== m.file);
  if (old.length === 0) return;
  const kept = m.previous.filter((p) => !old.includes(p));
  // Area files are content-addressed: one the current or a kept build still names stays.
  const named = new Set([...areaKeys(m.areas), ...kept.flatMap((p) => p.areas ?? [])]);
  for (const p of old) {
    await deps.storage.delete(p.file);
    for (const key of p.areas ?? []) {
      if (!named.has(key)) await deps.storage.delete(key);
    }
  }
  await writeManifest(deps.storage, { ...m, previous: kept });
  deps.log.info('old timetable builds deleted', { count: old.length });
}
