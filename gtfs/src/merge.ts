/**
 * Merges per-feed timetable files (sqlite.ts) into one file (server#172), so
 * the engine opens a single file. Each feed's rows are copied with their
 * integer ids moved past the rows already merged; ids pointing at other rows
 * move by the same amounts, so every reference stays inside its feed.
 */
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_VERSION, createSchema } from './sqlite.ts';

export interface MergeInput {
  /** Path of the feed's file. */
  path: string;
  /** The feed's attribution (JSON), written to feed.attribution. */
  attribution: unknown;
  /** Overrides the file's prefecture (a feed re-filed under another one). */
  prefId: number | null;
}

/** Tables with an integer primary key, whose ids move. */
const KEYED = ['feed', 'route', 'stop', 'shape', 'calendar', 'pattern', 'trip'] as const;
type Offsets = Record<(typeof KEYED)[number], number>;

/** Current public codes by Postgres id (routes, stops), filled in after the merge. */
export interface Codes {
  routes: ReadonlyMap<string, string>;
  stops: ReadonlyMap<string, string>;
}

export function mergeFeedFiles(path: string, inputs: readonly MergeInput[], build: Record<string, string>, codes?: Codes): void {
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
          insert into feed (id, key, organization_id, feed_id, pref_id, version_id, file_uid, name, timezone, operator_pg_id, attribution)
          select id + ${String(o.feed)}, key, organization_id, feed_id, ?, version_id, file_uid, name, timezone, operator_pg_id, ? from f.feed`)
          .run(input.prefId, input.attribution === null || input.attribution === undefined ? null : JSON.stringify(input.attribution));
        db.exec(`
          insert into route select id + ${String(o.route)}, feed + ${String(o.feed)}, gtfs_id, pg_id, code, name, short_name, color, text_color, route_type from f.route;
          insert into stop select id + ${String(o.stop)}, feed + ${String(o.feed)}, gtfs_id, pg_id, slug, code, name, lat, lon, platform_code from f.stop;
          insert into stop_rtree select id + ${String(o.stop)}, min_lon, max_lon, min_lat, max_lat from f.stop_rtree;
          insert into shape select id + ${String(o.shape)}, feed + ${String(o.feed)}, gtfs_id, pg_id, points from f.shape;
          insert into calendar select id + ${String(o.calendar)}, feed + ${String(o.feed)}, gtfs_id, pg_id, weekdays, start_date, end_date from f.calendar;
          insert into calendar_exception select calendar + ${String(o.calendar)}, start_date, end_date, type from f.calendar_exception;
          insert into pattern select id + ${String(o.pattern)}, feed + ${String(o.feed)}, key, pg_id, route + ${String(o.route)},
                                     shape + ${String(o.shape)}, direction, name from f.pattern;
          insert into pattern_stop select pattern + ${String(o.pattern)}, seq, stop + ${String(o.stop)}, arrival, departure from f.pattern_stop;
          insert into trip select id + ${String(o.trip)}, feed + ${String(o.feed)}, gtfs_id, pg_id, pattern + ${String(o.pattern)},
                                  calendar + ${String(o.calendar)}, start_time, headsign from f.trip;`);
        db.exec('commit');
      } catch (err) {
        if (db.isTransaction) db.exec('rollback');
        throw err;
      } finally {
        db.exec('detach database f');
      }
    }
    if (codes) {
      db.exec('begin');
      for (const table of ['route', 'stop'] as const) {
        const set = db.prepare(`update ${table} set code = ? where pg_id = ?`);
        for (const [pgId, code] of codes[table === 'route' ? 'routes' : 'stops']) set.run(code, pgId);
      }
      db.exec('commit');
    }
    const ins = db.prepare('insert into build (key, value) values (?, ?)');
    for (const [k, v] of Object.entries(build)) ins.run(k, v);
    db.exec('analyze; vacuum;');
  } finally {
    db.close();
  }
}
