/**
 * Imported timetables as SQLite files (server#172, step 2 of server#159;
 * tables in README.md, "Timetable files").
 *
 * One file per applied feed version, written from the same checked model the
 * importer writes to Postgres, and one merged file of every active version
 * (timetables.ts). Rows are keyed by their feed and GTFS id, so a row's
 * stable id is `<feed key>:<GTFS id>` (server#171); within a file, rows point
 * at each other by integer ids, which are only valid in that file.
 *
 * `pg_id` (and `operator_pg_id`) are the rows' Postgres ids, kept while
 * follows, trip instances and area files still use them: they go with the
 * Postgres rows in server#175. What can change without a new feed version
 * is filled in from Postgres when files are merged (merge.ts, extras.ts),
 * so it is null or empty in a per-feed file: `code`, the operator's slug,
 * name and default visibility, the feed's access ('restricted' until then) and live data addresses (`realtime`), the routes' slug, visibility, active flag and
 * sort order, `slug_history` and `public_code`.
 *
 * Read-only once written; the schema version is `PRAGMA user_version`.
 */
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { ImportModel } from './model.ts';

/**
 * 6: the feed's flat fare (server#111), boarding rules and headsigns per
 * pattern stop (server#114); every feed's file is built again. The engine
 * reads only 7 (engine/src/timetables/file.ts).
 * 7: the feed's access (server#217). An engine that doesn't know it refuses
 * the file, so it can't show a restricted feed to everyone. `feed.realtime`
 * (server#47) was added without a new version: feed files without the column
 * are merged as before, and the engine works without it.
 */
export const SCHEMA_VERSION = 7;

const SCHEMA = `
create table build (
  key text primary key,
  value text not null
) without rowid;

create table feed (
  id integer primary key,
  key text not null unique,
  organization_id text not null,
  feed_id text not null,
  pref_id integer,
  version_id text not null,
  file_uid text not null,
  name text not null,
  timezone text not null,
  operator_pg_id text,
  flat_fare integer,
  access text not null default 'restricted' check (access in ('open', 'restricted')),
  attribution text,
  realtime text,
  operator_slug text,
  operator_name text,
  default_visibility text
);

create table route (
  id integer primary key,
  feed integer not null references feed (id),
  gtfs_id text not null,
  pg_id text,
  code text,
  name text not null,
  short_name text,
  color text,
  text_color text,
  route_type integer not null,
  slug text,
  visibility text,
  active integer,
  sort_order integer,
  unique (feed, gtfs_id)
);

create table stop (
  id integer primary key,
  feed integer not null references feed (id),
  gtfs_id text not null,
  pg_id text,
  slug text,
  code text,
  name text not null,
  lat real not null,
  lon real not null,
  platform_code text,
  unique (feed, gtfs_id)
);

create virtual table stop_rtree using rtree (id, min_lon, max_lon, min_lat, max_lat);

create table shape (
  id integer primary key,
  feed integer not null references feed (id),
  gtfs_id text not null,
  pg_id text,
  points blob not null,
  unique (feed, gtfs_id)
);

create table calendar (
  id integer primary key,
  feed integer not null references feed (id),
  gtfs_id text not null,
  pg_id text,
  weekdays integer not null,
  start_date text not null,
  end_date text not null,
  unique (feed, gtfs_id)
);

create table calendar_exception (
  calendar integer not null references calendar (id),
  start_date text not null,
  end_date text not null,
  type text not null check (type in ('added', 'removed'))
);
create index calendar_exception_calendar on calendar_exception (calendar);

create table pattern (
  id integer primary key,
  feed integer not null references feed (id),
  key text not null,
  pg_id text,
  route integer not null references route (id),
  shape integer references shape (id),
  direction integer,
  name text not null,
  unique (feed, key)
);
create index pattern_route on pattern (route);

create table pattern_stop (
  pattern integer not null references pattern (id),
  seq integer not null,
  stop integer not null references stop (id),
  arrival integer not null,
  departure integer not null,
  pickup_type integer not null default 0,
  drop_off_type integer not null default 0,
  headsign text,
  primary key (pattern, seq)
) without rowid;
create index pattern_stop_stop on pattern_stop (stop);

create table trip (
  id integer primary key,
  feed integer not null references feed (id),
  gtfs_id text not null,
  pg_id text,
  pattern integer not null references pattern (id),
  calendar integer not null references calendar (id),
  start_time integer not null,
  headsign text,
  unique (feed, gtfs_id)
);
create index trip_pattern on trip (pattern);

-- Earlier slugs of routes and stops (old public links), merged file only.
create table slug_history (
  kind text not null check (kind in ('route', 'stop')),
  target integer not null,
  slug text not null
);
create index slug_history_slug on slug_history (slug);

-- Every public code of the feeds' operators, merged file only: also revoked
-- ones and tombstones (target null) of deleted routes and stops.
create table public_code (
  code text primary key,
  kind text not null check (kind in ('route', 'stop')),
  feed integer not null references feed (id),
  target integer,
  revoked integer not null
) without rowid;

-- Lookups by Postgres id, for files built before server#175 (empty since: no row has one).
create index route_pg_id on route (pg_id) where pg_id is not null;
create index stop_pg_id on stop (pg_id) where pg_id is not null;
-- Public links (/o/<operator>/s/<slug>) of the live API (server#173).
create index stop_slug on stop (slug) where slug is not null;
create index pattern_pg_id on pattern (pg_id) where pg_id is not null;
create index trip_pg_id on trip (pg_id) where pg_id is not null;
`;

/** Tables in the order they are filled (each points only at earlier ones). */
export const TABLES = ['feed', 'route', 'stop', 'shape', 'calendar', 'calendar_exception', 'pattern', 'pattern_stop', 'trip', 'slug_history', 'public_code'] as const;

export function createSchema(db: DatabaseSync): void {
  db.exec('pragma journal_mode = off; pragma synchronous = off;');
  db.exec(SCHEMA);
  db.exec(`pragma user_version = ${String(SCHEMA_VERSION)}`);
}

/** [lon, lat] pairs as little-endian float64s, lon first. */
export function packPoints(points: readonly (readonly [number, number])[]): Uint8Array {
  const a = new Float64Array(points.length * 2);
  points.forEach(([lon, lat], i) => { a[i * 2] = lon; a[i * 2 + 1] = lat; });
  return new Uint8Array(a.buffer);
}

export function unpackPoints(blob: Uint8Array): [number, number][] {
  const a = new Float64Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < a.length; i += 2) out.push([a[i] ?? 0, a[i + 1] ?? 0]);
  return out;
}

/** What the file says about its feed. */
export interface FeedMeta {
  key: string;
  organizationId: string;
  feedId: string;
  prefId: number | null;
  versionId: string;
  fileUid: string;
  /** The operator's name (I18n JSON), as written to Postgres. */
  name: Record<string, string>;
  timezone: string;
  operatorPgId: string | null;
}

/** Postgres ids of the rows the importer wrote, by GTFS id (pattern: import key; transitional, server#175). */
export interface PgIds {
  routes: Map<string, string>;
  stops: Map<string, string>;
  shapes: Map<string, string>;
  calendars: Map<string, string>;
  patterns: Map<string, string>;
  trips: Map<string, string>;
}

const json = (v: unknown): string | null => (v === null || v === undefined ? null : JSON.stringify(v));

/** Slugs in Postgres (the live API's public links, server#173), by GTFS id. */
export interface PgSlugs {
  stops: Map<string, string>;
}

/** Writes one feed version's timetable into a new file at `path` (replacing one there). */
export function writeFeedFile(path: string, meta: FeedMeta, model: ImportModel, pg: PgIds, slugs?: PgSlugs): void {
  rmSync(path, { force: true });
  const db = new DatabaseSync(path);
  try {
    createSchema(db);
    db.exec('begin');
    db.prepare(`insert into feed (id, key, organization_id, feed_id, pref_id, version_id, file_uid, name, timezone, operator_pg_id, flat_fare)
                values (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(meta.key, meta.organizationId, meta.feedId, meta.prefId, meta.versionId, meta.fileUid, JSON.stringify(meta.name), meta.timezone, meta.operatorPgId, model.flatFare);

    const routeId = new Map<string, number>();
    const insRoute = db.prepare(`insert into route (feed, gtfs_id, pg_id, name, short_name, color, text_color, route_type)
                                 values (1, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of model.routes) {
      const { lastInsertRowid } = insRoute.run(r.gtfsId, pg.routes.get(r.gtfsId) ?? null, JSON.stringify(r.name), r.shortName, r.color, r.textColor, r.routeType);
      routeId.set(r.gtfsId, Number(lastInsertRowid));
    }

    const stopId = new Map<string, number>();
    const insStop = db.prepare(`insert into stop (feed, gtfs_id, pg_id, slug, name, lat, lon, platform_code) values (1, ?, ?, ?, ?, ?, ?, ?)`);
    const insTree = db.prepare('insert into stop_rtree (id, min_lon, max_lon, min_lat, max_lat) values (?, ?, ?, ?, ?)');
    for (const s of model.stops) {
      const id = Number(insStop.run(s.gtfsId, pg.stops.get(s.gtfsId) ?? null, slugs?.stops.get(s.gtfsId) ?? null, JSON.stringify(s.name), s.lat, s.lon, s.platformCode).lastInsertRowid);
      insTree.run(id, s.lon, s.lon, s.lat, s.lat);
      stopId.set(s.gtfsId, id);
    }

    const shapeId = new Map<string, number>();
    const insShape = db.prepare('insert into shape (feed, gtfs_id, pg_id, points) values (1, ?, ?, ?)');
    for (const s of model.shapes) {
      shapeId.set(s.gtfsId, Number(insShape.run(s.gtfsId, pg.shapes.get(s.gtfsId) ?? null, packPoints(s.points)).lastInsertRowid));
    }

    const calendarId = new Map<string, number>();
    const insCalendar = db.prepare('insert into calendar (feed, gtfs_id, pg_id, weekdays, start_date, end_date) values (1, ?, ?, ?, ?, ?)');
    for (const c of model.calendars) {
      calendarId.set(c.gtfsId, Number(insCalendar.run(c.gtfsId, pg.calendars.get(c.gtfsId) ?? null, c.weekdays, c.startDate, c.endDate).lastInsertRowid));
    }
    const insException = db.prepare('insert into calendar_exception (calendar, start_date, end_date, type) values (?, ?, ?, ?)');
    for (const e of model.exceptions) {
      const c = calendarId.get(e.calendarGtfsId);
      if (c !== undefined) insException.run(c, e.startDate, e.endDate, e.type);
    }

    const patternId = new Map<string, number>();
    const insPattern = db.prepare('insert into pattern (feed, key, pg_id, route, shape, direction, name) values (1, ?, ?, ?, ?, ?, ?)');
    const insPatternStop = db.prepare('insert into pattern_stop (pattern, seq, stop, arrival, departure, pickup_type, drop_off_type, headsign) values (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const p of model.patterns) {
      const route = routeId.get(p.routeGtfsId);
      if (route === undefined) throw new Error(`pattern ${p.key}: unknown route ${p.routeGtfsId}`);
      const shape = p.shapeGtfsId === null ? null : (shapeId.get(p.shapeGtfsId) ?? null);
      const id = Number(insPattern.run(p.key, pg.patterns.get(p.key) ?? null, route, shape, p.direction, p.name).lastInsertRowid);
      patternId.set(p.key, id);
      for (const s of p.stops) {
        const stop = stopId.get(s.stopGtfsId);
        if (stop === undefined) throw new Error(`pattern ${p.key}: unknown stop ${s.stopGtfsId}`);
        insPatternStop.run(id, s.stopSequence, stop, s.arrival, s.departure, s.pickup ?? 0, s.dropOff ?? 0, json(s.headsign));
      }
    }

    const insTrip = db.prepare('insert into trip (feed, gtfs_id, pg_id, pattern, calendar, start_time, headsign) values (1, ?, ?, ?, ?, ?, ?)');
    for (const t of model.trips) {
      const pattern = patternId.get(t.patternKey);
      const calendar = calendarId.get(t.calendarGtfsId);
      if (pattern === undefined || calendar === undefined) throw new Error(`trip ${t.gtfsId}: unknown pattern or calendar`);
      insTrip.run(t.gtfsId, pg.trips.get(t.gtfsId) ?? null, pattern, calendar, t.startTime, json(t.headsign));
    }
    db.exec('commit');
    db.exec('vacuum');
  } finally {
    db.close();
  }
}

/** Row counts per table, for logs and the check. */
export function countRows(db: DatabaseSync): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = (db.prepare(`select count(*) as n from ${t}`).get() as { n: number }).n;
  return out;
}
