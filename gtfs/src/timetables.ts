/**
 * Timetable files in the bucket (server#172, step 2 of server#159), built
 * after each run. They are the only copy of imported timetables: Postgres
 * holds none since server#175.
 *
 * 1. Every active version of a listed feed with a feed key gets its own file
 *    (sqlite.ts), built once from our copy of the zip. Its rows have no
 *    Postgres ids, so readers key them by ref (server#174).
 * 2. The files are merged into one build (merge.ts), named by a hash of what
 *    went in, so a run without changes builds nothing.
 *    What can change without a new feed version (operator and route slugs,
 *    names, visibility, public codes, slug history: extras.ts) is filled in
 *    here, from Postgres, and is part of that hash. Public codes by ref are
 *    issued when a feed's file is built (server#174).
 * 3. The area files of the rider app's search are built from the merged
 *    file (areas/publish.ts, server#173).
 *    Feeds for signed-in clients only (`gtfs_source.access`, server#217)
 *    get files of their own.
 * 4. Follows by ref whose stop, route or trip left are ended (follows.ts,
 *    server#174), before riders see the build. Those of a route with a next
 *    edition move on to it, also in a run without a new build (server#498).
 * 5. `timetables/manifest.json` names the build and its area files. Replaced
 *    builds and their area files stay for KEEP_BUILDS_MS, so a reader that
 *    has just read the manifest still finds them, then they are deleted.
 *
 * The engine reads the build and serves the area files (server#173).
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import type postgres from 'postgres';
import { IMPORT_TIMEZONE, operatorName } from './apply.ts';
import { openFeed } from './feed.ts';
import { AREA_BUILD, AREA_FORMAT } from './areas/build.ts';
import type { ManifestAreas } from './areas/publish.ts';
import { areaKeys, publishAreas } from './areas/publish.ts';
import type { FeedAccess } from './access.ts';
import { extrasKey } from './extras.ts';
import { continueRefFollows, endRefFollows, forwardRouteCodes } from './follows.ts';
import { readPgExtras } from './extras-pg.ts';
import type { HeldLock } from './lock.ts';
import { ImportLockLost } from './lock.ts';
import type { Logger } from './log.ts';
import { errorMessage } from './log.ts';
import { mergeFeedFiles } from './merge.ts';
import { refOf } from './refs.ts';
import { buildModel } from './model.ts';
import type { PgIds } from './sqlite.ts';
import { SCHEMA_VERSION, countRows, writeFeedFile } from './sqlite.ts';
import type { Storage } from './storage.ts';
import { checkKey, sha256File, sha256Hex } from './storage.ts';

/** Imported rows have no Postgres ids since server#175. */
const NO_PG_IDS: PgIds = {
  routes: new Map(), stops: new Map(), shapes: new Map(), calendars: new Map(), patterns: new Map(), trips: new Map(),
};

export const MANIFEST_KEY = 'timetables/manifest.json';
export const KEEP_BUILDS_MS = 3 * 24 * 3600_000;
/** The most earlier files to remember of a feed whose follows are not checked. */
export const MAX_UNCHECKED_FILES = 5;

/** What a version's `timetable_file` records. */
export interface FeedFileRecord {
  key: string;
  sha256: string;
  bytes: number;
  schema: number;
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
  /** The build's area files (server#173): open feeds only, served to anyone. */
  areas?: ManifestAreas;
  /** The area files of restricted feeds, served only signed in (server#217). A key of its own, so an engine that doesn't know it never serves them. */
  restrictedAreas?: ManifestAreas;
  /**
   * Feeds whose follows are still to be checked against these earlier files,
   * the newest first (follows.ts, server#506): the check failed or was held,
   * or the feed is missing from this build.
   */
  unchecked?: { key: string; files: string[] }[];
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
  /** The run's import lock (server#400): asked for before each feed file, before the build is uploaded, before follows end or move, before old builds are deleted and before the manifest is written. */
  lock?: HeldLock;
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
  access: FeedAccess;
  operator_id: string;
  feed_key: string | null;
  version_id: string;
  file_uid: string;
  storage_key: string | null;
  timetable_file: FeedFileRecord | null;
  attribution: Record<string, unknown>;
  /** Live data addresses (vehicle_position_url, trip_update_url, alert_url, update_interval); {} without. */
  realtime: Record<string, unknown>;
}

const hex16 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

export async function buildTimetables(deps: TimetableDeps): Promise<TimetableSummary> {
  const { sql, log } = deps;
  const now = deps.now ?? (() => new Date());
  // The feeds riders see: listed, imported, with an active version.
  const feeds = await sql<ActiveFeed[]>`
    select s.id as source_id, s.organization_id, s.feed_id, s.feed_name, s.pref_id, s.access, s.operator_id, s.feed_key,
           v.id as version_id, v.file_uid, v.storage_key, v.timetable_file, s.realtime,
           jsonb_build_object(
             'publisher_name', s.organization_name, 'publisher_url', s.organization_url,
             'feed_name', s.feed_name, 'feed_page_url', s.feed_page_url,
             'licence_id', s.licence_id, 'licence_url', s.licence_url,
             'as_of', coalesce(v.last_updated_at, v.published_at, v.fetched_at),
             'timetable_starts_on', v.starts_on, 'timetable_ends_on', v.ends_on,
             'publisher_has_realtime', coalesce(s.realtime ? 'vehicle_position_url' or s.realtime ? 'trip_update_url', false),
             'obtained_at', v.fetched_at,
             'provider', s.provider,
             -- The source's own credit, as in the view (server#161).
             'provider_name', p.name, 'provider_url', p.url, 'provider_licence_id', p.licence_id) as attribution
      from public.gtfs_source s
      join public.gtfs_provider p on p.id = s.provider
      join public.operator o on o.id = s.operator_id and o.source = 'import'
      join public.gtfs_source_version v on v.source_id = s.id and v.status = 'active'
     where s.status not in ('excluded', 'gone')
       and (${deps.onlySources ?? null}::uuid[] is null or s.id = any(${deps.onlySources ?? null}::uuid[]))
     order by s.feed_key, s.id`;
  const summary: TimetableSummary = { feeds: 0, feedFilesBuilt: 0, feedFilesFailed: 0, withoutKey: 0, build: null };
  await mkdir(deps.workDir, { recursive: true });
  await dropStaleWork(deps.workDir, now(), log);
  const work = await mkdtemp(join(deps.workDir, 'timetables-'));
  /** The merged build in the bucket until a manifest names it. */
  let unnamed: string | null = null;
  try {
    const manifest = await readManifest(deps.storage);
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
        await deps.lock?.confirm();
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
    // Riders of all feeds still move on within it.
    if (summary.feedFilesFailed > 0) {
      await continueFollows(deps, manifest, work);
      return summary;
    }
    await forwardCodes(deps, ready, manifest, work);

    const operatorIds = ready.map((f) => f.operator_id);
    const extras = await readPgExtras(sql, operatorIds);
    const buildId = (): string => hex16(JSON.stringify([
      SCHEMA_VERSION,
      ready.map((f) => ({ key: f.feed_key, file: f.timetable_file.sha256, prefId: f.pref_id, access: f.access, attribution: f.attribution, realtime: f.realtime })),
      extrasKey(extras),
      AREA_FORMAT, AREA_BUILD,
    ]));
    if (manifest?.build === buildId()) {
      await dropOldBuilds(deps, await continueFollows(deps, manifest, work) ?? manifest, now());
      return summary;
    }

    const started = Date.now();
    const local: { path: string; attribution: unknown; access: FeedAccess; realtime: Record<string, unknown>; prefId: number | null }[] = [];
    for (const [i, f] of ready.entries()) {
      const path = join(work, `feed-${String(i)}.sqlite`);
      let got = await deps.storage.getToFile(f.timetable_file.key, path);
      if (!got || got.sha256 !== f.timetable_file.sha256) {
        // Recorded but gone or changed in the bucket: build it again (its sha, and so the build id, may change).
        log.warn(got ? 'timetable file changed in the bucket: built again' : 'timetable file missing in the bucket: built again',
          { feed: `${f.organization_id}/${f.feed_id}`, file: f.timetable_file.key });
        await deps.lock?.confirm();
        try {
          f.timetable_file = await buildFeedFile(deps, f, f.feed_key, work, now());
          summary.feedFilesBuilt++;
          got = await deps.storage.getToFile(f.timetable_file.key, path);
          if (got?.sha256 !== f.timetable_file.sha256) throw new Error(`${f.timetable_file.key} not readable as written`);
          await forwardCodes(deps, [f], manifest, work);
        } catch (err) {
          summary.feedFilesFailed++;
          log.error('timetable file not built', { feed: `${f.organization_id}/${f.feed_id}`, error: errorMessage(err) });
          await continueFollows(deps, manifest, work);
          return summary;
        }
      }
      local.push({ path, attribution: f.attribution, access: f.access, realtime: f.realtime, prefId: f.pref_id });
    }
    const build = buildId();
    const builtAt = now().toISOString();
    const mergedPath = join(work, 'merged.sqlite');
    mergeFeedFiles(mergedPath, local, { build, built_at: builtAt, schema: String(SCHEMA_VERSION), feeds: String(ready.length) }, extras);
    const sha = await sha256File(mergedPath);
    // The content's hash too: the same build made twice differs (built_at), and must never overwrite the file a manifest names.
    const file = checkKey(`timetables/builds/${build}-${sha.slice(0, 16)}.sqlite`);
    const mergedBytes = (await stat(mergedPath)).size;
    await deps.lock?.confirm();
    await deps.storage.putFile(file, mergedPath, sha);
    if (file !== manifest?.file) unnamed = file;
    const areas = await publishAreas({ path: mergedPath, access: 'open', storage: deps.storage, log });
    // Also without any restricted feed: the empty catalogue replaces an earlier one.
    const restrictedAreas = await publishAreas({ path: mergedPath, access: 'restricted', storage: deps.storage, log });
    await deps.lock?.confirm();
    // Before the manifest: riders never see a build whose follows are still to end. If writing the
    // manifest fails, the next run publishes the same build (the follows are already ended).
    const earlier = earlierFiles(manifest);
    const open = await endRefFollows(deps, mergedPath, ready.map((f) => f.feed_key), earlier, work);
    const unchecked = uncheckedFeeds(earlier, open, new Map(ready.map((f) => [f.feed_key, f.timetable_file.key])));
    const next: Manifest = {
      v: 1, schema: SCHEMA_VERSION, build, file, bytes: mergedBytes, sha256: sha, builtAt,
      feeds: ready.map((f) => ({ key: f.feed_key, version: f.version_id, fileUid: f.file_uid, prefId: f.pref_id, file: f.timetable_file.key })),
      areas,
      restrictedAreas,
      ...(unchecked.length > 0 ? { unchecked } : {}),
      previous: replacedBuilds(manifest, file, builtAt),
    };
    await deps.lock?.confirm();
    // From here on the manifest may name it, also if the answer to the upload is lost.
    unnamed = null;
    await putManifest(deps.storage, next);
    summary.build = build;
    const db = new DatabaseSync(mergedPath, { readOnly: true });
    let counts: Record<string, number>;
    try {
      counts = countRows(db);
    } finally {
      db.close();
    }
    log.info('timetable build published', { build, feeds: ready.length, bytes: mergedBytes, ms: Date.now() - started, ...counts });
    await dropOldBuilds(deps, next, now());
    return summary;
  } catch (err) {
    // No manifest names it, so nothing else would ever delete it.
    if (unnamed) await deps.storage.delete(unnamed).catch((e: unknown) => { log.warn('unused timetable build not deleted', { file: unnamed, error: errorMessage(e) }); });
    throw err;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Removes work folders of runs that ended without cleaning up (a crash, a
 * stop): the work folder is a volume since server#160, not a tmpfs that a
 * restart empties. Only those older than a day, so a run going on now
 * (a build in a test, or one that lost its lock) keeps its folder.
 */
export async function dropStaleWork(workDir: string, now: Date, log: Logger): Promise<void> {
  let names: string[];
  try {
    names = await readdir(workDir);
  } catch (err) {
    log.warn('timetable work folder not readable for cleanup', { error: errorMessage(err) });
    return;
  }
  for (const name of names) {
    if (!name.startsWith('timetables-')) continue;
    const path = join(workDir, name);
    try {
      if (now.getTime() - (await stat(path)).mtimeMs < 24 * 3600_000) continue;
      await rm(path, { recursive: true, force: true });
      log.info('stale timetable work folder removed', { folder: name });
    } catch (err) {
      log.warn('stale timetable work folder not removed', { folder: name, error: errorMessage(err) });
    }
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
  if (manifest.areas) replaced.areas = [...areaKeys(manifest.areas), ...areaKeys(manifest.restrictedAreas)];
  for (const p of [replaced, ...manifest.previous]) {
    if (p.file !== file && !out.some((q) => q.file === p.file)) out.push(p);
  }
  return out;
}

/** The files each feed's follows were last checked against, the newest first: the published one, then those a check is still due for. */
export function earlierFiles(manifest: Manifest | null): Map<string, string[]> {
  const out = new Map((manifest?.feeds ?? []).map((f) => [f.key, [f.file]]));
  for (const u of manifest?.unchecked ?? []) out.set(u.key, [...new Set([...(out.get(u.key) ?? []), ...u.files])]);
  return out;
}

/** What the new manifest remembers: the feeds in `open`, and those that are not in the build (`files`: its file of each feed). */
export function uncheckedFeeds(earlier: ReadonlyMap<string, readonly string[]>, open: ReadonlySet<string>, files: ReadonlyMap<string, string>): NonNullable<Manifest['unchecked']> {
  return [...earlier].flatMap(([key, old]) => {
    if (files.has(key) && !open.has(key)) return [];
    const all = old.filter((f) => f !== files.get(key));
    // The oldest always: the last one checked to the end.
    const rest = all.length > MAX_UNCHECKED_FILES ? [...all.slice(0, MAX_UNCHECKED_FILES - 1), ...all.slice(-1)] : all;
    return rest.length > 0 ? [{ key, files: rest }] : [];
  });
}

/** Moves riders on within the published build, and checks the feeds whose check is still due. Returns the manifest as it is then. */
async function continueFollows(deps: TimetableDeps, manifest: Manifest | null, work: string): Promise<Manifest | null> {
  if (!manifest) return null;
  const { unchecked = [], ...rest } = manifest;
  const checked = await continueRefFollows(deps, manifest.feeds, new Map(unchecked.map((u) => [u.key, u.files])), work);
  if (checked.size === 0) return manifest;
  const left = unchecked.filter((u) => !checked.has(u.key));
  const next: Manifest = { ...rest, ...(left.length > 0 ? { unchecked: left } : {}) };
  await deps.lock?.confirm();
  await putManifest(deps.storage, next);
  return next;
}

/**
 * Leads the codes of routes that are in the published build, but no longer in
 * their feed's file, to their next editions (server#498). Before the codes are
 * read for the merge, and with every run until the new files are published.
 * For a feed that is back after builds without it: from its last file.
 */
async function forwardCodes(deps: TimetableDeps, feeds: readonly { feed_key: string; timetable_file: FeedFileRecord }[], manifest: Manifest | null, work: string): Promise<void> {
  const published = earlierFiles(manifest);
  for (const { feed_key: key, timetable_file: { key: file } } of feeds) {
    const before = published.get(key)?.[0];
    if (before === undefined || before === file) continue;
    const [newPath, oldPath] = [join(work, `codes-new-${key}.sqlite`), join(work, `codes-old-${key}.sqlite`)];
    for (let attempt = 1; ; attempt++) {
      try {
        // A file missing in the bucket: a new one is built again below, and its codes led on then; an old one is lost.
        if (!(await deps.storage.getToFile(before, oldPath)) || !(await deps.storage.getToFile(file, newPath))) break;
        await deps.lock?.confirm();
        const forwarded = await forwardRouteCodes(deps.sql, key, newPath, oldPath);
        if (forwarded > 0) deps.log.info('public codes lead to the next edition', { feed_key: key, forwarded });
        break;
      } catch (err) {
        if (err instanceof ImportLockLost) throw err;
        // After this build is published nothing tells what left, so try again; but codes don't hold the timetable back.
        if (attempt < 3) {
          await setTimeout(attempt * 2000);
          continue;
        }
        deps.log.error('public codes not led to the next edition', { feed_key: key, error: errorMessage(err) });
        break;
      }
    }
    await rm(newPath, { force: true });
    await rm(oldPath, { force: true });
  }
}

async function buildFeedFile(deps: TimetableDeps, f: ActiveFeed, feedKey: string, work: string, now: Date): Promise<FeedFileRecord> {
  if (!f.storage_key) throw new Error('the active version has no copy');
  const zip = await deps.storage.get(f.storage_key);
  if (!zip) throw new Error(`our copy ${f.storage_key} is missing`);
  // The same model the importer applied: buildModel is pure.
  const model = buildModel(openFeed(zip));
  const name = `${f.organization_id}/${f.feed_id}`;
  const path = join(work, `${f.version_id}.sqlite`);
  writeFeedFile(path, {
    key: feedKey, organizationId: f.organization_id, feedId: f.feed_id, prefId: f.pref_id, versionId: f.version_id,
    fileUid: f.file_uid, name: operatorName(model, { feedName: f.feed_name, organizationId: f.organization_id, feedId: f.feed_id }),
    timezone: IMPORT_TIMEZONE,
    operatorPgId: f.operator_id,
  }, model, NO_PG_IDS, { stops: new Map() });
  const sha256 = await sha256File(path);
  const bytes = (await stat(path)).size;
  const key = checkKey(`timetables/feeds/${feedKey}/${sha256.slice(0, 16)}.sqlite`);
  await deps.storage.putFile(key, path, sha256);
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
  await rm(path, { force: true });
  const record: FeedFileRecord = { key, sha256, bytes, schema: SCHEMA_VERSION, builtAt: now.toISOString() };
  // Only if the version is still active: a run that applied a newer one meanwhile builds its own.
  await deps.sql`
    update public.gtfs_source_version set timetable_file = ${deps.sql.json(record)}
     where id = ${f.version_id} and status = 'active'`;
  deps.log.info('timetable file built', { feed: name, bytes });
  return record;
}

export async function readManifest(storage: Storage): Promise<Manifest | null> {
  const body = await storage.get(MANIFEST_KEY);
  if (!body) return null;
  const m = JSON.parse(body.toString('utf8')) as Partial<Manifest> | null;
  // Another format (a later schema's manifest): built again as this one.
  return m?.v === 1 ? (m as Manifest) : null;
}

/** Overwrites what an earlier run wrote: ask for the import lock right before. */
async function putManifest(storage: Storage, m: Manifest): Promise<void> {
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
  await deps.lock?.confirm();
  const kept = m.previous.filter((p) => !old.includes(p));
  // Area files are content-addressed: one the current or a kept build still names stays.
  const named = new Set([...areaKeys(m.areas), ...areaKeys(m.restrictedAreas), ...kept.flatMap((p) => p.areas ?? [])]);
  for (const p of old) {
    await deps.storage.delete(p.file);
    for (const key of p.areas ?? []) {
      if (!named.has(key)) await deps.storage.delete(key);
    }
  }
  await deps.lock?.confirm();
  await putManifest(deps.storage, { ...m, previous: kept });
  deps.log.info('old timetable builds deleted', { count: old.length });
}
