/**
 * The timetable file as a publisher's live data needs it (server#47): the
 * feeds with live data addresses, and trips by their GTFS id with their
 * stops and the days they run. Read as it is needed: a poll names only the
 * trips running now, and patterns and calendars are kept per open file.
 *
 * Imported rows are named by ref (`<feed key>:<GTFS id>`) and file keys, as
 * in the live API (timetables/directory.ts); a file from before server#175,
 * with Postgres ids, gives no feeds.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { runsOn } from '../alerts/timetable.ts';
import { stableRef } from '../ref.ts';
import type { CalendarRow } from '../store/store.ts';
import { filePatternId } from '../timetables/directory.ts';

export interface PublisherFeed {
  key: string;
  timezone: string;
  tripUpdates: string | null;
  vehiclePositions: string | null;
  alerts: string | null;
  /** How often the publisher says it updates (s); null: not said. */
  intervalS: number | null;
}

export interface FileStop { sequence: number; stopId: string; gtfsId: string; arrivalOffsetS: number; departureOffsetS: number }
export interface FilePattern { id: string; routeId: string; stops: readonly FileStop[] }
export interface FileTrip { ref: string; startTimeS: number; pattern: FilePattern; runs(date: string): boolean }

interface OpenFile {
  feeds: Map<string, PublisherFeed>;
  trip: StatementSync;
  route: StatementSync;
  stopRoutes: StatementSync;
  patternStops: StatementSync;
  calendar: StatementSync;
  exceptions: StatementSync;
  patterns: Map<number, FilePattern | null>;
  calendars: Map<number, CalendarRow | null>;
  /** Trips by route ref; 0 without the route. */
  tripCounts: Map<string, number>;
}

const NO_HOLIDAYS: ReadonlySet<string> = new Set();

const address = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function readFeeds(db: DatabaseSync): Map<string, PublisherFeed> {
  const out = new Map<string, PublisherFeed>();
  // A build of a gtfs service from before server#47 has no such column.
  if (!db.prepare('pragma table_info(feed)').all().some((c) => (c as { name: string }).name === 'realtime')) return out;
  const rows = db.prepare(`
    select f.key, f.timezone, f.realtime from feed f
     where f.realtime is not null and f.operator_pg_id is not null
       and not exists (select 1 from stop s where s.feed = f.id and s.pg_id is not null)`).all() as { key: string; timezone: string; realtime: string }[];
  for (const r of rows) {
    let rt: Record<string, unknown>;
    try {
      rt = (JSON.parse(r.realtime) ?? {}) as Record<string, unknown>;
    } catch {
      continue; // One bad entry must not cost the others.
    }
    const interval = rt.update_interval;
    const feed: PublisherFeed = {
      key: r.key, timezone: r.timezone, tripUpdates: address(rt.trip_update_url), vehiclePositions: address(rt.vehicle_position_url), alerts: address(rt.alert_url),
      intervalS: typeof interval === 'number' && Number.isFinite(interval) && interval > 0 ? interval : null,
    };
    if (feed.tripUpdates !== null || feed.vehiclePositions !== null || feed.alerts !== null) out.set(r.key, feed);
  }
  return out;
}

export class PublisherTimetable {
  readonly #db: () => DatabaseSync | null;
  readonly #open = new WeakMap<DatabaseSync, OpenFile>();

  /** `db`: the timetable file open now, or null without one. */
  constructor(db: () => DatabaseSync | null) {
    this.#db = db;
  }

  #file(): OpenFile | null {
    const db = this.#db();
    if (!db) return null;
    let f = this.#open.get(db);
    if (!f) {
      f = {
        feeds: readFeeds(db),
        trip: db.prepare(`
          select t.start_time, t.calendar, p.id as pattern, p.key as pattern_key, r.gtfs_id as route
            from trip t join feed f on f.id = t.feed join pattern p on p.id = t.pattern join route r on r.id = p.route
           where f.key = ? and t.gtfs_id = ?`),
        route: db.prepare(`
          select r.id, (select count(*) from pattern p join trip t on t.pattern = p.id where p.route = r.id) as trips
            from route r join feed f on f.id = r.feed where f.key = ? and r.gtfs_id = ?`),
        stopRoutes: db.prepare(`
          select distinct r.gtfs_id from stop s join feed f on f.id = s.feed join pattern_stop ps on ps.stop = s.id
                 join pattern p on p.id = ps.pattern join route r on r.id = p.route
           where f.key = ? and s.gtfs_id = ?`),
        patternStops: db.prepare(`
          select ps.seq, ps.arrival, ps.departure, s.gtfs_id from pattern_stop ps join stop s on s.id = ps.stop where ps.pattern = ? order by ps.seq`),
        calendar: db.prepare('select weekdays, start_date, end_date from calendar where id = ?'),
        exceptions: db.prepare('select start_date, end_date, type from calendar_exception where calendar = ?'),
        patterns: new Map(),
        calendars: new Map(),
        tripCounts: new Map(),
      };
      this.#open.set(db, f);
    }
    return f;
  }

  /** Feeds of the file with a live data address, by feed key. */
  feeds(): ReadonlyMap<string, PublisherFeed> {
    return this.#file()?.feeds ?? new Map<string, PublisherFeed>();
  }

  /** The file open now, only to be compared: refs found in one file may be gone in the next. */
  get file(): object | null {
    return this.#db();
  }

  hasRoute(feedKey: string, gtfsId: string): boolean {
    return this.tripCount(feedKey, gtfsId) > 0;
  }

  /** How many trips the route has; 0: no such route. */
  tripCount(feedKey: string, gtfsId: string): number {
    const f = this.#file();
    const ref = stableRef(feedKey, gtfsId);
    if (!f || ref === undefined) return 0;
    let n = f.tripCounts.get(ref);
    if (n === undefined) {
      n = (f.route.get(feedKey, gtfsId) as { trips: number } | undefined)?.trips ?? 0;
      // Not remembered for unknown ids: a feed can name any number of them.
      if (n > 0) f.tripCounts.set(ref, n);
    }
    return n;
  }

  /** Refs of the routes that serve the stop. */
  routesAt(feedKey: string, stopGtfsId: string): string[] {
    const rows = (this.#file()?.stopRoutes.all(feedKey, stopGtfsId) ?? []) as { gtfs_id: string }[];
    return rows.flatMap((r) => stableRef(feedKey, r.gtfs_id) ?? []);
  }

  trip(feedKey: string, gtfsId: string): FileTrip | undefined {
    const f = this.#file();
    const ref = stableRef(feedKey, gtfsId);
    if (!f || ref === undefined) return undefined;
    const row = f.trip.get(feedKey, gtfsId) as { start_time: number; calendar: number; pattern: number; pattern_key: string; route: string } | undefined;
    if (!row) return undefined;
    let pattern = f.patterns.get(row.pattern);
    if (pattern === undefined) f.patterns.set(row.pattern, pattern = readPattern(f, feedKey, row));
    const calendar = this.#calendar(f, row.calendar);
    if (!pattern || !calendar) return undefined;
    return { ref, startTimeS: row.start_time, pattern, runs: (date) => runsOn(calendar, date, NO_HOLIDAYS) };
  }

  #calendar(f: OpenFile, id: number): CalendarRow | null {
    let c = f.calendars.get(id);
    if (c === undefined) {
      const row = f.calendar.get(id) as { weekdays: number; start_date: string; end_date: string } | undefined;
      c = row ? { id: String(id), weekdays: row.weekdays, startDate: row.start_date, endDate: row.end_date, skipNationalHolidays: false, added: [], removed: [] } : null;
      if (c) for (const e of f.exceptions.all(id) as { start_date: string; end_date: string; type: 'added' | 'removed' }[]) c[e.type].push({ start: e.start_date, end: e.end_date });
      f.calendars.set(id, c);
    }
    return c;
  }
}

function readPattern(f: OpenFile, feedKey: string, row: { pattern: number; pattern_key: string; route: string }): FilePattern | null {
  const routeId = stableRef(feedKey, row.route);
  const stops = (f.patternStops.all(row.pattern) as { seq: number; arrival: number; departure: number; gtfs_id: string }[]).flatMap((s): FileStop[] => {
    const stopId = stableRef(feedKey, s.gtfs_id);
    return stopId === undefined ? [] : [{ sequence: s.seq, stopId, gtfsId: s.gtfs_id, arrivalOffsetS: s.arrival, departureOffsetS: s.departure }];
  });
  return routeId === undefined || stops.length === 0 ? null : { id: filePatternId(feedKey, row.pattern_key), routeId, stops };
}
