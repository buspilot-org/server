/**
 * Imported operators for the live API, from the timetable file (server#173)
 * instead of Postgres:
 *
 * - `head()`: their operators and routes, read once per file and held in
 *   memory (small: one row per operator and route);
 * - stops, patterns, trips, public codes and earlier slugs: looked up per
 *   request, each one indexed query, so the big tables (Japan-wide hundreds
 *   of thousands of stops and millions of pattern stops) stay on disk.
 *
 * A feed whose rows are in Postgres is answered by their ids (`pg_id`). A
 * feed without rows (server#175: none of its stops has a Postgres id) is
 * answered by refs (routes, stops, trips) and file keys (patterns,
 * `<feed key>#pattern:<key>`), as follows by ref and their alerts name
 * them (server#174). What can change in Postgres without a new feed
 * version (slugs, visibility, codes) is written into the file by the gtfs
 * service at each build (gtfs/src/extras.ts), so a change reaches the
 * engine with the next build.
 *
 * The file may be replaced between two requests; statements are prepared
 * per open file and never kept across a switch. An operator claimed since
 * the file was built is still in it: `scoped()` answers only for the
 * operators that are imported now.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { I18nText } from '../core/types.ts';
import type { Attribution, LiveOperatorRow, LivePatternStopRow, LiveRouteRow, LiveStopRow, LiveTripRow, PublicCodeRow, Visibility } from '../live/types.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { parseRef, stableRef } from '../ref.ts';
import { unpackPoints } from './points.ts';

/** feed.attribution as the gtfs service writes it (gtfs/src/timetables.ts). */
export interface AttributionRow {
  publisher_name: string | null;
  publisher_url: string | null;
  feed_name: string | null;
  feed_page_url: string | null;
  licence_id: string | null;
  licence_url: string | null;
  as_of: string | null;
  timetable_starts_on: string | null;
  timetable_ends_on: string | null;
  obtained_at?: string | null;
  provider_name: I18nText;
  provider_url: string;
  provider_licence_id: string | null;
}

export function attributionOf(a: AttributionRow): Attribution {
  return {
    publisherName: a.publisher_name,
    publisherUrl: a.publisher_url,
    feedName: a.feed_name,
    feedPageUrl: a.feed_page_url,
    licenceId: a.licence_id,
    licenceUrl: a.licence_url,
    // Timestamps as ISO 8601 in UTC.
    asOf: a.as_of ? new Date(a.as_of).toISOString() : null,
    timetableStartsOn: a.timetable_starts_on,
    timetableEndsOn: a.timetable_ends_on,
    obtainedAt: a.obtained_at ? new Date(a.obtained_at).toISOString() : null,
    provider: { name: a.provider_name, url: a.provider_url, licenceId: a.provider_licence_id },
  };
}

/** Imported operators and their routes, as in the live snapshot. */
export interface ImportedHead {
  operators: LiveOperatorRow[];
  routes: LiveRouteRow[];
}

const EMPTY_HEAD: ImportedHead = { operators: [], routes: [] };

interface Statements {
  stop: StatementSync;
  stopBySlug: StatementSync;
  trip: StatementSync;
  patternRoute: StatementSync;
  patternStops: StatementSync;
  stopRoutes: StatementSync;
  code: StatementSync;
  oldSlug: StatementSync;
  routeByRef: StatementSync;
  stopByRef: StatementSync;
  shapes: StatementSync;
  stopRef: StatementSync;
  tripRef: StatementSync;
  patternRouteKey: StatementSync;
  patternStopsKey: StatementSync;
  stopRoutesRef: StatementSync;
  shapesRef: StatementSync;
  /** Keys of the feeds without Postgres rows: answered by ref. */
  byRefFeeds: Set<string>;
}

const PATTERN_KEY = '#pattern:';

/** A pattern of a feed without rows: `<feed key>#pattern:<key>` (as engine/src/timetables/alerts.ts names it). */
export function filePatternId(feedKey: string, key: string): string {
  return `${feedKey}${PATTERN_KEY}${key}`;
}

function parseFilePatternId(id: string): { feedKey: string; key: string } | undefined {
  const i = id.indexOf(PATTERN_KEY);
  return i > 0 ? { feedKey: id.slice(0, i), key: id.slice(i + PATTERN_KEY.length) } : undefined;
}

/** A shape of an imported route: its ref, the directions of the patterns that use it, and [lon, lat] points. */
export interface RouteShape {
  ref: string;
  directions: number[];
  coordinates: [number, number][];
}

interface StopRow {
  pg_id: string | null;
  slug: string | null;
  name: string;
  lat: number;
  lon: number;
  gtfs_id: string;
  feed_key: string;
  operator_pg_id: string;
}

const STOP = `
  select s.pg_id, s.slug, s.name, s.lat, s.lon, s.gtfs_id, f.key as feed_key, f.operator_pg_id
    from stop s join feed f on f.id = s.feed`;

export class ImportedLookup {
  readonly #db: () => DatabaseSync | null;
  readonly #prepared = new WeakMap<DatabaseSync, Statements>();
  readonly #heads = new WeakMap<DatabaseSync, ImportedHead>();
  /** Shapes by route, per file: read and decoded once, the most recent routes kept. */
  readonly #shapes = new WeakMap<DatabaseSync, Map<string, CachedShape[]>>();

  readonly #log: Logger | null;

  /** `db`: the timetable file open now, or null without one. */
  constructor(db: () => DatabaseSync | null, log: Logger | null = null) {
    this.#db = db;
    this.#log = log;
  }

  #statements(): Statements | null {
    const db = this.#db();
    if (!db) return null;
    let s = this.#prepared.get(db);
    if (!s) {
      s = {
        stop: db.prepare(`${STOP} where s.pg_id = ? and f.operator_pg_id is not null`),
        stopBySlug: db.prepare(`${STOP} where s.slug = ? and f.operator_pg_id = ?`),
        trip: db.prepare(`
          select t.pg_id, p.pg_id as pattern_pg_id, t.start_time, t.headsign, f.operator_pg_id
            from trip t join pattern p on p.id = t.pattern join feed f on f.id = t.feed
           where t.pg_id = ? and p.pg_id is not null`),
        patternRoute: db.prepare(`
          select r.pg_id, f.operator_pg_id from pattern p join route r on r.id = p.route join feed f on f.id = p.feed
           where p.pg_id = ? and r.pg_id is not null`),
        patternStops: db.prepare(`
          select ps.seq, s.pg_id as stop_pg_id, ps.arrival, ps.departure, f.operator_pg_id
            from pattern p join pattern_stop ps on ps.pattern = p.id join stop s on s.id = ps.stop join feed f on f.id = p.feed
           where p.pg_id = ? and s.pg_id is not null order by ps.seq`),
        stopRoutes: db.prepare(`
          select distinct r.pg_id, f.operator_pg_id
            from stop s join pattern_stop ps on ps.stop = s.id join pattern p on p.id = ps.pattern join route r on r.id = p.route
                 join feed f on f.id = s.feed
           where s.pg_id = ? and r.pg_id is not null and p.pg_id is not null`),
        code: db.prepare(`
          select c.kind, c.revoked, f.operator_pg_id, tf.key as feed_key, coalesce(r.pg_id, s.pg_id) as target_pg_id,
                 coalesce(r.gtfs_id, s.gtfs_id) as target_gtfs_id
            from public_code c join feed f on f.id = c.feed
                 left join route r on c.kind = 'route' and r.id = c.target
                 left join stop s on c.kind = 'stop' and s.id = c.target
                 left join feed tf on tf.id = coalesce(r.feed, s.feed)
           where c.code = ?`),
        oldSlug: db.prepare(`
          select coalesce(r.pg_id, s.pg_id) as pg_id
            from slug_history h
                 left join route r on h.kind = 'route' and r.id = h.target
                 left join stop s on h.kind = 'stop' and s.id = h.target
                 join feed f on f.id = coalesce(r.feed, s.feed)
           where h.slug = ? and h.kind = ? and f.operator_pg_id = ?`),
        routeByRef: db.prepare(`
          select r.pg_id, f.operator_pg_id from route r join feed f on f.id = r.feed
           where f.key = ? and r.gtfs_id = ?`),
        stopByRef: db.prepare(`
          select s.pg_id, f.operator_pg_id from stop s join feed f on f.id = s.feed
           where f.key = ? and s.gtfs_id = ?`),
        shapes: db.prepare(`
          select sh.gtfs_id, f.key as feed_key, sh.points, f.operator_pg_id,
                 json_group_array(distinct p.direction) filter (where p.direction is not null) as directions
            from route r join pattern p on p.route = r.id join shape sh on sh.id = p.shape join feed f on f.id = sh.feed
           where r.pg_id = ?
           group by sh.id order by sh.gtfs_id`),
        // Feeds without rows (byRefFeeds decides): by GTFS id in the feed.
        stopRef: db.prepare(`${STOP} where f.key = ? and s.gtfs_id = ? and f.operator_pg_id is not null`),
        tripRef: db.prepare(`
          select t.start_time, t.headsign, p.key as pattern_key, f.operator_pg_id
            from trip t join pattern p on p.id = t.pattern join feed f on f.id = t.feed
           where f.key = ? and t.gtfs_id = ?`),
        patternRouteKey: db.prepare(`
          select r.gtfs_id, f.operator_pg_id from pattern p join route r on r.id = p.route join feed f on f.id = p.feed
           where f.key = ? and p.key = ?`),
        patternStopsKey: db.prepare(`
          select ps.seq, s.gtfs_id as stop_gtfs_id, ps.arrival, ps.departure, f.operator_pg_id
            from pattern p join pattern_stop ps on ps.pattern = p.id join stop s on s.id = ps.stop join feed f on f.id = p.feed
           where f.key = ? and p.key = ? order by ps.seq`),
        stopRoutesRef: db.prepare(`
          select distinct r.gtfs_id, f.operator_pg_id
            from stop s join pattern_stop ps on ps.stop = s.id join pattern p on p.id = ps.pattern join route r on r.id = p.route
                 join feed f on f.id = s.feed
           where f.key = ? and s.gtfs_id = ?`),
        shapesRef: db.prepare(`
          select sh.gtfs_id, f.key as feed_key, sh.points, f.operator_pg_id,
                 json_group_array(distinct p.direction) filter (where p.direction is not null) as directions
            from route r join pattern p on p.route = r.id join shape sh on sh.id = p.shape join feed f on f.id = sh.feed
           where f.key = ? and r.gtfs_id = ?
           group by sh.id order by sh.gtfs_id`),
        byRefFeeds: byRefFeedsOf(db),
      };
      this.#prepared.set(db, s);
    }
    return s;
  }

  /**
   * The file's operators and routes (those Postgres knew at the build), read
   * once per file. An operator with more than one feed takes the first by key.
   * A file whose rows can't be read gives none (logged once), so the live
   * directory of Office operators still loads.
   */
  head(): ImportedHead {
    const db = this.#db();
    if (!db) return EMPTY_HEAD;
    let head = this.#heads.get(db);
    if (!head) {
      try {
        head = readHead(db);
      } catch (err) {
        this.#log?.error('imported operators not readable from the timetable file: none in the live API', { error: errorMessage(err) });
        head = EMPTY_HEAD;
      }
      this.#heads.set(db, head);
    }
    return head;
  }

  /** Lookups answering only for operators that `imported` says are imported now. */
  scoped(imported: (operatorId: string) => boolean): ImportedScope {
    const st = (): Statements | null => this.#statements();
    const ok = (r: { operator_pg_id: string | null } | undefined): boolean => r !== undefined && r.operator_pg_id !== null && imported(r.operator_pg_id);
    // A ref of a feed without rows, or undefined (then the id is a Postgres id).
    const refIn = (s: Statements, id: string): { feedKey: string; gtfsId: string } | undefined => {
      const parsed = id.includes(':') ? parseRef(id) : undefined;
      return parsed && s.byRefFeeds.has(parsed.feedKey) ? parsed : undefined;
    };
    const fileKeyIn = (s: Statements, id: string): { feedKey: string; key: string } | undefined => {
      const parsed = parseFilePatternId(id);
      return parsed && s.byRefFeeds.has(parsed.feedKey) ? parsed : undefined;
    };
    return {
      stop(id) {
        const s = st();
        if (!s) return undefined;
        const ref = refIn(s, id);
        const row = (ref ? s.stopRef.get(ref.feedKey, ref.gtfsId) : s.stop.get(id)) as StopRow | undefined;
        return row && ok(row) ? stopRow(row) : undefined;
      },
      stopBySlug(operatorId, slug) {
        if (!imported(operatorId)) return undefined;
        const row = st()?.stopBySlug.get(slug, operatorId) as StopRow | undefined;
        return row ? stopRow(row) : undefined;
      },
      trip(id) {
        const s = st();
        if (!s) return undefined;
        const ref = refIn(s, id);
        if (ref) {
          const r = s.tripRef.get(ref.feedKey, ref.gtfsId) as { start_time: number; headsign: string | null; pattern_key: string; operator_pg_id: string | null } | undefined;
          if (!r || !ok(r)) return undefined;
          return { id, patternId: filePatternId(ref.feedKey, r.pattern_key), startTimeS: r.start_time, headsign: parseName(r.headsign), vehicleId: null };
        }
        const row = s.trip.get(id) as { pg_id: string; pattern_pg_id: string; start_time: number; headsign: string | null; operator_pg_id: string | null } | undefined;
        if (!row || !ok(row)) return undefined;
        return { id: row.pg_id, patternId: row.pattern_pg_id, startTimeS: row.start_time, headsign: parseName(row.headsign), vehicleId: null };
      },
      patternRoute(patternId) {
        const s = st();
        if (!s) return undefined;
        const key = fileKeyIn(s, patternId);
        if (key) {
          const r = s.patternRouteKey.get(key.feedKey, key.key) as { gtfs_id: string; operator_pg_id: string | null } | undefined;
          return r && ok(r) ? stableRef(key.feedKey, r.gtfs_id) : undefined;
        }
        const row = s.patternRoute.get(patternId) as { pg_id: string; operator_pg_id: string | null } | undefined;
        return row && ok(row) ? row.pg_id : undefined;
      },
      patternStops(patternId) {
        const s = st();
        if (!s) return undefined;
        const key = fileKeyIn(s, patternId);
        if (key) {
          const ref = (s.patternStopsKey.all(key.feedKey, key.key)) as { seq: number; stop_gtfs_id: string; arrival: number; departure: number; operator_pg_id: string | null }[];
          if (ref.length === 0 || !ok(ref[0])) return undefined;
          return ref.flatMap((r) => {
            const stopId = stableRef(key.feedKey, r.stop_gtfs_id);
            return stopId === undefined ? [] : [{ patternId, sequence: r.seq, stopId, arrivalOffsetS: r.arrival, departureOffsetS: r.departure }];
          });
        }
        const rows = (s.patternStops.all(patternId)) as { seq: number; stop_pg_id: string; arrival: number; departure: number; operator_pg_id: string | null }[];
        if (rows.length === 0 || !ok(rows[0])) return undefined;
        return rows.map((r) => ({ patternId, sequence: r.seq, stopId: r.stop_pg_id, arrivalOffsetS: r.arrival, departureOffsetS: r.departure }));
      },
      stopRoutes(stopId) {
        const s = st();
        if (!s) return [];
        const ref = refIn(s, stopId);
        if (ref) {
          return (s.stopRoutesRef.all(ref.feedKey, ref.gtfsId) as { gtfs_id: string; operator_pg_id: string | null }[])
            .filter(ok).flatMap((r) => stableRef(ref.feedKey, r.gtfs_id) ?? []);
        }
        const rows = (s.stopRoutes.all(stopId)) as { pg_id: string; operator_pg_id: string | null }[];
        return rows.filter(ok).map((r) => r.pg_id);
      },
      code(code) {
        const s = st();
        const row = s?.code.get(code) as
          { kind: 'route' | 'stop'; revoked: number; operator_pg_id: string | null; feed_key: string | null; target_pg_id: string | null; target_gtfs_id: string | null } | undefined;
        if (!s || !row || !ok(row)) return undefined;
        // A target in a feed without rows: by ref, with its own feed's key (a
        // code may be filed under another feed of its operator).
        const targetId = row.feed_key !== null && s.byRefFeeds.has(row.feed_key)
          ? (row.target_gtfs_id === null ? null : stableRef(row.feed_key, row.target_gtfs_id) ?? null)
          : row.target_pg_id;
        return { code, kind: row.kind, operatorId: row.operator_pg_id, targetId, revoked: row.revoked === 1 };
      },
      oldSlug(kind, operatorId, slug) {
        if (!imported(operatorId)) return undefined;
        return (st()?.oldSlug.get(slug, kind, operatorId) as { pg_id: string | null } | undefined)?.pg_id ?? undefined;
      },
      byRef(kind, ref) {
        const parsed = parseRef(ref);
        const s = st();
        if (!parsed || !s) return undefined;
        const row = (kind === 'route' ? s.routeByRef : s.stopByRef).get(parsed.feedKey, parsed.gtfsId) as
          { pg_id: string | null; operator_pg_id: string | null } | undefined;
        if (!row || !ok(row)) return undefined;
        // A feed without rows answers by ref: the canonical ref is the id.
        if (s.byRefFeeds.has(parsed.feedKey)) return stableRef(parsed.feedKey, parsed.gtfsId);
        return row.pg_id ?? undefined;
      },
      shapes: (routeId) => {
        const db = this.#db();
        if (!db) return [];
        let cache = this.#shapes.get(db);
        if (!cache) this.#shapes.set(db, cache = new Map<string, CachedShape[]>());
        let rows = cache.get(routeId);
        if (rows) {
          cache.delete(routeId);
        } else {
          rows = readShapes(st(), routeId, refIn);
          if (cache.size >= SHAPE_CACHE_ROUTES) cache.delete(cache.keys().next().value ?? '');
        }
        cache.set(routeId, rows);
        const first = rows[0];
        return first !== undefined && imported(first.operatorId)
          ? rows.map((r) => ({ ref: r.ref, directions: r.directions, coordinates: r.coordinates }))
          : [];
      },
    };
  }
}

/** Imported operators' rows by Postgres id, or by ref in a feed without rows (only operators imported now). */
export interface ImportedScope {
  stop(id: string): LiveStopRow | undefined;
  /** By the stop's current slug. */
  stopBySlug(operatorId: string, slug: string): LiveStopRow | undefined;
  /** Imported trips have no vehicle. */
  trip(id: string): LiveTripRow | undefined;
  /** The pattern's route. */
  patternRoute(patternId: string): string | undefined;
  /** The pattern's stops in order, or undefined for an unknown pattern. */
  patternStops(patternId: string): LivePatternStopRow[] | undefined;
  /** Routes whose patterns serve the stop. */
  stopRoutes(stopId: string): string[];
  /** A public code of an imported operator, also a revoked one or a tombstone (targetId null). */
  code(code: string): PublicCodeRow | undefined;
  /** The route or stop an earlier slug of the operator named. */
  oldSlug(kind: 'route' | 'stop', operatorId: string, slug: string): string | undefined;
  /** The route or stop a ref names (server#174): its Postgres id, or the ref in a feed without rows. */
  byRef(kind: 'route' | 'stop', ref: string): string | undefined;
  /** The shapes of the route's patterns (server#174), by shape id; empty for an unknown route or one without shapes. */
  shapes(routeId: string): RouteShape[];
}

/** Routes whose shapes stay decoded per file. */
const SHAPE_CACHE_ROUTES = 200;

/** About 10 cm: enough for a map, a third of the JSON of full doubles. */
const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

type CachedShape = RouteShape & { operatorId: string };

function readShapes(
  st: Statements | null, routeId: string, refIn: (s: Statements, id: string) => { feedKey: string; gtfsId: string } | undefined,
): CachedShape[] {
  const ref = st ? refIn(st, routeId) : undefined;
  const rows = (ref ? st?.shapesRef.all(ref.feedKey, ref.gtfsId) : st?.shapes.all(routeId) ?? []) as
    { gtfs_id: string; feed_key: string; points: Uint8Array; operator_pg_id: string | null; directions: string }[];
  return rows.flatMap((r) => (r.operator_pg_id === null ? [] : [{
    operatorId: r.operator_pg_id,
    ref: stableRef(r.feed_key, r.gtfs_id) ?? r.gtfs_id,
    directions: (JSON.parse(r.directions) as number[]).sort((a, b) => a - b),
    coordinates: unpackPoints(r.points).map(([lon, lat]): [number, number] => [round6(lon), round6(lat)]),
  }]));
}

function readHead(db: DatabaseSync): ImportedHead {
  const feeds = db.prepare(`
    select key, timezone, operator_pg_id, operator_slug, operator_name, default_visibility, attribution from feed
     where operator_pg_id is not null and operator_slug is not null order by key`).all() as {
    key: string; timezone: string; operator_pg_id: string; operator_slug: string; operator_name: string;
    default_visibility: Visibility; attribution: string | null;
  }[];
  const operators = new Map<string, LiveOperatorRow>();
  for (const f of feeds) {
    if (operators.has(f.operator_pg_id)) continue;
    operators.set(f.operator_pg_id, {
      id: f.operator_pg_id, slug: f.operator_slug, name: parseName(f.operator_name) ?? {}, timezone: f.timezone,
      defaultVisibility: f.default_visibility, attribution: f.attribution === null ? null : attributionOf(JSON.parse(f.attribution) as AttributionRow),
      feedKey: f.key, imported: true,
    });
  }
  const byRef = byRefFeedsOf(db);
  const restricted = restrictedFeedsOf(db);
  const routes = (db.prepare(`
    select r.pg_id, r.gtfs_id, r.slug, r.name, r.short_name, r.color, r.text_color, r.visibility, r.active, f.key as feed_key, f.operator_pg_id
      from route r join feed f on f.id = r.feed
     where f.operator_pg_id is not null and f.operator_slug is not null`).all() as {
    pg_id: string | null; gtfs_id: string; slug: string | null; name: string; short_name: string | null; color: string | null; text_color: string | null;
    visibility: Visibility | null; active: number | null; feed_key: string; operator_pg_id: string;
  }[]).flatMap((r) => {
    const ref = stableRef(r.feed_key, r.gtfs_id);
    // A feed without rows: by ref, its slug too (routes have no slug without a row), shown by the operator's default.
    if (byRef.has(r.feed_key)) {
      if (ref === undefined) return [];
      return [{
        id: ref, operatorId: r.operator_pg_id, slug: ref, name: parseName(r.name) ?? {}, shortName: r.short_name,
        color: r.color, textColor: r.text_color, visibility: null, active: true, ref, ...(restricted.has(r.feed_key) ? { restricted: true as const } : {}),
      } satisfies LiveRouteRow];
    }
    if (r.pg_id === null || r.slug === null) return [];
    const row: LiveRouteRow = {
      id: r.pg_id, operatorId: r.operator_pg_id, slug: r.slug, name: parseName(r.name) ?? {}, shortName: r.short_name,
      color: r.color, textColor: r.text_color, visibility: r.visibility, active: r.active === 1,
    };
    if (ref !== undefined) row.ref = ref;
    if (restricted.has(r.feed_key)) row.restricted = true;
    return [row];
  });
  return { operators: [...operators.values()], routes };
}

/** Keys of the feeds not marked open (server#217). A file before schema 7 has only open feeds. */
function restrictedFeedsOf(db: DatabaseSync): Set<string> {
  const { user_version: version } = db.prepare('pragma user_version').get() as { user_version: number };
  if (version < 7) return new Set();
  return new Set((db.prepare("select key from feed where access <> 'open'").all() as { key: string }[]).map((r) => r.key));
}

/** Keys of the file's feeds that have no Postgres rows (none of their stops has a Postgres id). */
const byRefCache = new WeakMap<DatabaseSync, Set<string>>();
function byRefFeedsOf(db: DatabaseSync): Set<string> {
  const cached = byRefCache.get(db);
  if (cached) return cached;
  const rows = db.prepare(`
    select f.key from feed f
     where f.operator_pg_id is not null and not exists (select 1 from stop s where s.feed = f.id and s.pg_id is not null)`).all() as { key: string }[];
  const keys = new Set(rows.map((r) => r.key));
  byRefCache.set(db, keys);
  return keys;
}

function stopRow(r: StopRow): LiveStopRow {
  const ref = stableRef(r.feed_key, r.gtfs_id);
  const row: LiveStopRow = {
    id: r.pg_id ?? ref ?? '', operatorId: r.operator_pg_id, slug: r.slug ?? '', name: parseName(r.name) ?? {}, lon: r.lon, lat: r.lat,
  };
  if (ref !== undefined) row.ref = ref;
  return row;
}

function parseName(json: string | null): I18nText | null {
  return json === null ? null : JSON.parse(json) as I18nText;
}
