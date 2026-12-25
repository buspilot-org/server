/**
 * Merges per-feed timetable files (sqlite.ts) into one file (server#172), so
 * the engine opens a single file. Each feed's rows are copied with their
 * integer ids moved past the rows already merged; ids pointing at other rows
 * move by the same amounts, so every reference stays inside its feed.
 */
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { FeedAccess } from './access.ts';
import type { PgExtras } from './extras.ts';
import { gtfsIdOf } from './refs.ts';
import { SCHEMA_VERSION, createSchema } from './sqlite.ts';

export interface MergeInput {
  /** Path of the feed's file. */
  path: string;
  /** The feed's attribution (JSON), written to feed.attribution. */
  attribution: unknown;
  /** Who gets the feed's timetable in bulk (server#217), written to feed.access. */
  access: FeedAccess;
  /** The publisher's live data addresses (gtfs_source.realtime, server#47), written to feed.realtime as JSON; empty or missing: null. */
  realtime?: Record<string, unknown> | null;
  /** Overrides the file's prefecture (a feed re-filed under another one). */
  prefId: number | null;
}

/** Tables with an integer primary key, whose ids move. */
const KEYED = ['feed', 'route', 'stop', 'shape', 'calendar', 'pattern', 'trip'] as const;
type Offsets = Record<(typeof KEYED)[number], number>;

/**
 * `extras`: what Postgres says about the feeds' operators, routes, stops and
 * codes (extras.ts), filled in after the merge.
 */
export function mergeFeedFiles(path: string, inputs: readonly MergeInput[], build: Record<string, string>, extras?: PgExtras): void {
  rmSync(path, { force: true });
  const db = new DatabaseSync(path, { allowExtension: false });
  try {
    createSchema(db);
    const max = (table: string): number => (db.prepare(`select coalesce(max(id), 0) as n from ${table}`).get() as { n: number }).n;
    for (const input of inputs) {
      db.prepare('attach database ? as f').run(input.path);
      try {
        const version = (db.prepare('pragma f.user_version').get() as { user_version: number }).user_version;
        if (version !== SCHEMA_VERSION) throw new Error(`${input.path}: schema ${String(version)}, expected ${String(SCHEMA_VERSION)}`);
        const o = Object.fromEntries(KEYED.map((t) => [t, max(t)])) as Offsets;
        db.exec('begin');
        db.prepare(`
          insert into feed (id, key, organization_id, feed_id, pref_id, version_id, file_uid, name, timezone, operator_pg_id, flat_fare, access, attribution, realtime)
          select id + ${String(o.feed)}, key, organization_id, feed_id, ?, version_id, file_uid, name, timezone, operator_pg_id, flat_fare, ?, ?, ? from f.feed`)
          .run(input.prefId, input.access, input.attribution === null || input.attribution === undefined ? null : JSON.stringify(input.attribution),
            input.realtime && Object.keys(input.realtime).length > 0 ? JSON.stringify(input.realtime) : null);
        db.exec(`
          insert into route (id, feed, gtfs_id, pg_id, code, name, short_name, color, text_color, route_type)
            select id + ${String(o.route)}, feed + ${String(o.feed)}, gtfs_id, pg_id, code, name, short_name, color, text_color, route_type from f.route;
          insert into stop (id, feed, gtfs_id, pg_id, slug, code, name, lat, lon, platform_code)
            select id + ${String(o.stop)}, feed + ${String(o.feed)}, gtfs_id, pg_id, slug, code, name, lat, lon, platform_code from f.stop;
          insert into stop_rtree select id + ${String(o.stop)}, min_lon, max_lon, min_lat, max_lat from f.stop_rtree;
          insert into shape (id, feed, gtfs_id, pg_id, points)
            select id + ${String(o.shape)}, feed + ${String(o.feed)}, gtfs_id, pg_id, points from f.shape;
          insert into calendar (id, feed, gtfs_id, pg_id, weekdays, start_date, end_date)
            select id + ${String(o.calendar)}, feed + ${String(o.feed)}, gtfs_id, pg_id, weekdays, start_date, end_date from f.calendar;
          insert into calendar_exception (calendar, start_date, end_date, type)
            select calendar + ${String(o.calendar)}, start_date, end_date, type from f.calendar_exception;
          insert into pattern (id, feed, key, pg_id, route, shape, direction, name)
            select id + ${String(o.pattern)}, feed + ${String(o.feed)}, key, pg_id, route + ${String(o.route)},
                   shape + ${String(o.shape)}, direction, name from f.pattern;
          insert into pattern_stop (pattern, seq, stop, arrival, departure, pickup_type, drop_off_type, headsign)
            select pattern + ${String(o.pattern)}, seq, stop + ${String(o.stop)}, arrival, departure, pickup_type, drop_off_type, headsign from f.pattern_stop;
          insert into trip (id, feed, gtfs_id, pg_id, pattern, calendar, start_time, headsign)
            select id + ${String(o.trip)}, feed + ${String(o.feed)}, gtfs_id, pg_id, pattern + ${String(o.pattern)},
                   calendar + ${String(o.calendar)}, start_time, headsign from f.trip;`);
        db.exec('commit');
      } catch (err) {
        if (db.isTransaction) db.exec('rollback');
        throw err;
      } finally {
        db.exec('detach database f');
      }
    }
    if (extras) fillExtras(db, extras);
    const ins = db.prepare('insert into build (key, value) values (?, ?)');
    for (const [k, v] of Object.entries(build)) ins.run(k, v);
    db.exec('analyze; vacuum;');
  } finally {
    db.close();
  }
}

/** Writes the Postgres values (extras.ts) into the merged file's rows, by Postgres id. */
function fillExtras(db: DatabaseSync, x: PgExtras): void {
  db.exec('begin');
  try {
    const setFeed = db.prepare('update feed set operator_slug = ?, operator_name = ?, default_visibility = ? where operator_pg_id = ?');
    for (const [id, o] of x.operators) setFeed.run(o.slug, JSON.stringify(o.name), o.defaultVisibility, id);
    const setRoute = db.prepare('update route set slug = ?, visibility = ?, active = ?, sort_order = ? where pg_id = ?');
    for (const [id, r] of x.routes) setRoute.run(r.slug, r.visibility, r.active ? 1 : 0, r.sortOrder, id);
    const rowId = {
      route: db.prepare('select id from route where pg_id = ?'),
      stop: db.prepare('select id from stop where pg_id = ?'),
    };
    const idOf = (kind: 'route' | 'stop', pgId: string): number | null => (rowId[kind].get(pgId) as { id: number } | undefined)?.id ?? null;
    const addHistory = db.prepare('insert into slug_history (kind, target, slug) values (?, ?, ?)');
    for (const h of x.slugHistory) {
      const target = idOf(h.kind, h.targetId);
      if (target !== null) addHistory.run(h.kind, target, h.slug);
    }
    // A code belongs to the feed of its ref, else of its operator (one feed per imported operator; the first if more).
    const feedOf = db.prepare('select id from feed where operator_pg_id = ? order by key limit 1');
    const feedByKey = db.prepare('select id from feed where key = ?');
    const byGtfsId = {
      route: db.prepare('select id from route where feed = ? and gtfs_id = ?'),
      stop: db.prepare('select id from stop where feed = ? and gtfs_id = ?'),
    };
    const addCode = db.prepare('insert into public_code (code, kind, feed, target, revoked) values (?, ?, ?, ?, ?)');
    const setCode = {
      route: db.prepare('update route set code = ? where id = ?'),
      stop: db.prepare('update stop set code = ? where id = ?'),
    };
    for (const c of x.codes) {
      const keyed = c.feedKey ? (feedByKey.get(c.feedKey) as { id: number } | undefined)?.id : undefined;
      const feed = keyed ?? (feedOf.get(c.operatorId) as { id: number } | undefined)?.id;
      if (feed === undefined) continue;
      // By Postgres id while it has a row, else by ref (server#174). A target
      // not in the file (deleted meanwhile), or gone, counts as a tombstone.
      const gtfsId = c.targetId === null && keyed !== undefined && c.ref && c.feedKey ? gtfsIdOf(c.ref, c.feedKey) : null;
      const target = c.gone ? null
        : c.targetId !== null ? idOf(c.kind, c.targetId)
        : gtfsId !== null ? ((byGtfsId[c.kind].get(feed, gtfsId) as { id: number } | undefined)?.id ?? null)
        : null;
      addCode.run(c.code, c.kind, feed, target, c.revoked ? 1 : 0);
      if (target !== null && !c.revoked && !c.forwarded) setCode[c.kind].run(c.code, target);
    }
    db.exec('commit');
  } catch (err) {
    if (db.isTransaction) db.exec('rollback');
    throw err;
  }
}
