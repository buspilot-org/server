/**
 * Imported operators' stops, patterns and trips for the live API, looked up
 * in the timetable file per request (server#173) instead of being held in
 * memory: the big tables (Japan-wide hundreds of thousands of stops and
 * millions of pattern stops) stay on disk, each lookup is one indexed query.
 *
 * Rows carry Postgres ids (`pg_id`), which the live API and follows still
 * use until server#175. What can change without a new file stays in
 * Postgres and in memory: imported operators, routes (active, visibility),
 * public codes and slug history (store/live.ts).
 *
 * The file may be replaced between two requests; statements are prepared
 * per open file and never kept across a switch. An operator claimed since
 * the file was built is still in it: `scoped()` answers only for the
 * operators that are imported now.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { I18nText } from '../core/types.ts';
import type { LivePatternStopRow, LiveStopRow, LiveTripRow } from '../live/types.ts';
import { stableRef } from '../ref.ts';

interface Statements {
  stop: StatementSync;
  stopBySlug: StatementSync;
  trip: StatementSync;
  patternRoute: StatementSync;
  patternStops: StatementSync;
  stopRoutes: StatementSync;
}

interface StopRow {
  pg_id: string;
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

  /** `db`: the timetable file open now, or null without one. */
  constructor(db: () => DatabaseSync | null) {
    this.#db = db;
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
      };
      this.#prepared.set(db, s);
    }
    return s;
  }

  /** Lookups answering only for operators that `imported` says are imported now. */
  scoped(imported: (operatorId: string) => boolean): ImportedScope {
    const st = (): Statements | null => this.#statements();
    const ok = (r: { operator_pg_id: string | null } | undefined): boolean => r !== undefined && r.operator_pg_id !== null && imported(r.operator_pg_id);
    return {
      stop(id) {
        const row = st()?.stop.get(id) as StopRow | undefined;
        return row && ok(row) ? stopRow(row) : undefined;
      },
      stopBySlug(operatorId, slug) {
        if (!imported(operatorId)) return undefined;
        const row = st()?.stopBySlug.get(slug, operatorId) as StopRow | undefined;
        return row ? stopRow(row) : undefined;
      },
      trip(id) {
        const row = st()?.trip.get(id) as { pg_id: string; pattern_pg_id: string; start_time: number; headsign: string | null; operator_pg_id: string | null } | undefined;
        if (!row || !ok(row)) return undefined;
        return { id: row.pg_id, patternId: row.pattern_pg_id, startTimeS: row.start_time, headsign: parseName(row.headsign), vehicleId: null };
      },
      patternRoute(patternId) {
        const row = st()?.patternRoute.get(patternId) as { pg_id: string; operator_pg_id: string | null } | undefined;
        return row && ok(row) ? row.pg_id : undefined;
      },
      patternStops(patternId) {
        const rows = (st()?.patternStops.all(patternId) ?? []) as { seq: number; stop_pg_id: string; arrival: number; departure: number; operator_pg_id: string | null }[];
        if (rows.length === 0 || !ok(rows[0])) return undefined;
        return rows.map((r) => ({ patternId, sequence: r.seq, stopId: r.stop_pg_id, arrivalOffsetS: r.arrival, departureOffsetS: r.departure }));
      },
      stopRoutes(stopId) {
        const rows = (st()?.stopRoutes.all(stopId) ?? []) as { pg_id: string; operator_pg_id: string | null }[];
        return rows.filter(ok).map((r) => r.pg_id);
      },
    };
  }
}

/** Imported operators' rows by Postgres id (only operators imported now). */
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
}

function stopRow(r: StopRow): LiveStopRow {
  const row: LiveStopRow = {
    id: r.pg_id, operatorId: r.operator_pg_id, slug: r.slug ?? '', name: parseName(r.name) ?? {}, lon: r.lon, lat: r.lat,
  };
  const ref = stableRef(r.feed_key, r.gtfs_id);
  if (ref !== undefined) row.ref = ref;
  return row;
}

function parseName(json: string | null): I18nText | null {
  return json === null ? null : JSON.parse(json) as I18nText;
}
