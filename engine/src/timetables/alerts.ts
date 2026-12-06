/**
 * Timetables for timetable-based alerts (server#94) from the timetable file
 * (server#173): only the patterns that pass a followed stop, with their
 * trips and calendars, so the engine no longer holds every imported
 * timetable in memory.
 *
 * Followed stops are named by Postgres id (follows by row) or by ref
 * (follows by ref, server#174). A feed whose rows are in Postgres is keyed
 * by their ids (`pg_id`), as follows by row name them. A feed without rows
 * (server#175) is keyed by refs (stops, routes, trips) and file keys
 * (patterns, calendars), as follows by ref name them, and brings the names
 * of its followed stops and routes, which Postgres no longer has.
 *
 * Imports never skip national holidays (their files list them), so there
 * are no holidays to add.
 *
 * Memory (server#211): with all of Japan in one file, followed stops can
 * pull in tens of thousands of trips. Timetables are built one operator at
 * a time from streamed rows, so the caller can index each and drop its rows
 * before the next; only followed stops get a stop id and a name (the other
 * stops of a pattern only give their times), and each stop and route id is
 * one string.
 */
import type { DatabaseSync } from 'node:sqlite';
import { parseRef, stableRef } from '../ref.ts';
import type { CalendarRow, ImportedTimetable, TimetablePatternRow, TimetableStopRow, TimetableTripRow } from '../store/store.ts';

const IN = 'in (select value from json_each(?))';

type I18n = Record<string, string>;

interface OperatorPatterns {
  operatorId: string;
  timezone: string;
  /** Keyed by ref: the feed has no rows. */
  byRef: boolean;
  patterns: TimetablePatternRow[];
  routes: Map<string, { id: string; name: I18n; shortName: string | null }>;
  /** File pattern id → pattern key. */
  keys: Map<number, string>;
}

const parseName = (s: string | null): I18n => (s ? (JSON.parse(s) as I18n) : {});

/** File ids of the followed stops: Postgres ids (follows by row) or refs (follows by ref). */
function followedFileStops(db: DatabaseSync, stopIds: Iterable<string>): Set<number> {
  const pgIds: string[] = [];
  const fileStops = new Set<number>();
  const byKey = db.prepare('select s.id from stop s join feed f on f.id = s.feed where f.key = ? and s.gtfs_id = ? and s.pg_id is null');
  for (const id of new Set(stopIds)) {
    const ref = id.includes(':') ? parseRef(id) : undefined;
    if (ref === undefined) {
      pgIds.push(id);
      continue;
    }
    const row = byKey.get(ref.feedKey, ref.gtfsId) as { id: number } | undefined;
    if (row) fileStops.add(row.id);
  }
  if (pgIds.length > 0) {
    for (const r of db.prepare(`select id from stop where pg_id ${IN}`).iterate(JSON.stringify(pgIds)) as Iterable<{ id: number }>) fileStops.add(r.id);
  }
  return fileStops;
}

/** The patterns that pass the followed stops, by operator (few rows: at most one per pattern). */
function patternsByOperator(db: DatabaseSync, fileStops: ReadonlySet<number>): Map<string, OperatorPatterns> {
  const rows = db.prepare(`
    select p.id, p.pg_id, p.key, r.pg_id as route_pg_id, r.gtfs_id as route_gtfs_id, r.name as route_name, r.short_name as route_short_name,
           f.key as feed_key, f.operator_pg_id, f.timezone
      from pattern p join route r on r.id = p.route join feed f on f.id = p.feed
     where p.id in (select distinct ps.pattern from pattern_stop ps where ps.stop ${IN})
       and f.operator_pg_id is not null`)
    .iterate(JSON.stringify([...fileStops])) as Iterable<{
      id: number; pg_id: string | null; key: string; route_pg_id: string | null; route_gtfs_id: string; route_name: string; route_short_name: string | null;
      feed_key: string; operator_pg_id: string; timezone: string;
    }>;
  // A feed is by ref once none of its stops has a row (as private.import_has_rows),
  // not because one pattern lacks a row: a feed with rows skips those, as before.
  const hasRows = db.prepare('select exists (select 1 from stop s join feed f on f.id = s.feed where f.key = ? and s.pg_id is not null) as yes');
  const feedHasRows = new Map<string, boolean>();
  const rowsOf = (feedKey: string): boolean => {
    let yes = feedHasRows.get(feedKey);
    if (yes === undefined) {
      yes = (hasRows.get(feedKey) as { yes: number }).yes === 1;
      feedHasRows.set(feedKey, yes);
    }
    return yes;
  };
  const out = new Map<string, OperatorPatterns>();
  for (const p of rows) {
    // Never mixed in one operator: the first feed decides.
    const byRef = !rowsOf(p.feed_key);
    if (!byRef && (p.pg_id === null || p.route_pg_id === null)) continue;
    let o = out.get(p.operator_pg_id);
    if (!o) {
      o = { operatorId: p.operator_pg_id, timezone: p.timezone, byRef, patterns: [], routes: new Map(), keys: new Map() };
      out.set(p.operator_pg_id, o);
    }
    if (o.byRef !== byRef) continue;
    const routeRef = stableRef(p.feed_key, p.route_gtfs_id);
    const routeId = byRef ? routeRef : p.route_pg_id;
    if (routeId === undefined || routeId === null) continue;
    // One string per route: the pattern and the route share it.
    const route = byRef ? o.routes.get(routeId) : undefined;
    const id = route?.id ?? routeId;
    const key = byRef ? `${p.feed_key}#pattern:${p.key}` : (p.pg_id ?? '');
    o.patterns.push({ id: key, routeId: id, ...(routeRef === undefined ? {} : { routeRef: byRef ? id : routeRef }) });
    if (byRef && !route) o.routes.set(id, { id, name: parseName(p.route_name), shortName: p.route_short_name });
    o.keys.set(p.id, key);
  }
  for (const [id, o] of out) if (o.keys.size === 0) out.delete(id);
  return out;
}

/** One operator's timetable for its patterns at the followed stops. */
function operatorTimetable(db: DatabaseSync, o: OperatorPatterns, fileStops: ReadonlySet<number>): ImportedTimetable {
  const patterns = JSON.stringify([...o.keys.keys()]);
  const stopNames = new Map<string, I18n>();
  /** Followed stops' ids, one string each (by file id); other stops of a pattern have none. */
  const stopIds = new Map<number, string | undefined>();
  const patternStops: TimetableStopRow[] = [];
  const stopRows = db.prepare(`
    select ps.pattern, ps.seq, ps.stop, s.pg_id as stop_pg_id, s.gtfs_id as stop_gtfs_id, f.key as feed_key, ps.arrival, ps.departure
      from pattern_stop ps join stop s on s.id = ps.stop join feed f on f.id = s.feed
     where ps.pattern ${IN} order by ps.pattern, ps.seq`)
    .iterate(patterns) as Iterable<{
      pattern: number; seq: number; stop: number; stop_pg_id: string | null; stop_gtfs_id: string; feed_key: string;
      arrival: number; departure: number;
    }>;
  for (const s of stopRows) {
    const key = o.keys.get(s.pattern);
    if (key === undefined) continue;
    let stopId: string | undefined;
    if (fileStops.has(s.stop)) {
      if (stopIds.has(s.stop)) stopId = stopIds.get(s.stop);
      else {
        stopId = o.byRef ? stableRef(s.feed_key, s.stop_gtfs_id) : (s.stop_pg_id ?? undefined);
        stopIds.set(s.stop, stopId);
      }
    }
    patternStops.push({
      patternId: key, sequence: s.seq, ...(stopId === undefined ? {} : { stopId }),
      arrivalOffsetS: s.arrival, departureOffsetS: s.departure,
    });
  }
  if (o.byRef && stopIds.size > 0) {
    const names = db.prepare(`select id, name from stop where id ${IN}`).iterate(JSON.stringify([...stopIds.keys()])) as Iterable<{ id: number; name: string }>;
    for (const n of names) {
      const id = stopIds.get(n.id);
      if (id !== undefined) stopNames.set(id, parseName(n.name));
    }
  }

  const calendarRows = db.prepare(`
    select c.id, c.pg_id, c.gtfs_id, f.key as feed_key, c.weekdays, c.start_date, c.end_date from calendar c join feed f on f.id = c.feed
     where c.id in (select t.calendar from trip t where t.pattern ${IN})`)
    .iterate(patterns) as Iterable<{ id: number; pg_id: string | null; gtfs_id: string; feed_key: string; weekdays: number; start_date: string; end_date: string }>;
  const calendars = new Map<number, CalendarRow>();
  for (const c of calendarRows) {
    const id = c.pg_id ?? `${c.feed_key}#calendar:${c.gtfs_id}`;
    calendars.set(c.id, { id, weekdays: c.weekdays, startDate: c.start_date, endDate: c.end_date, skipNationalHolidays: false, added: [], removed: [] });
  }
  if (calendars.size > 0) {
    const exceptions = db.prepare(`select calendar, start_date, end_date, type from calendar_exception where calendar ${IN} order by calendar, start_date`)
      .iterate(JSON.stringify([...calendars.keys()])) as Iterable<{ calendar: number; start_date: string; end_date: string; type: 'added' | 'removed' }>;
    for (const e of exceptions) calendars.get(e.calendar)?.[e.type].push({ start: e.start_date, end: e.end_date });
  }

  const trips: TimetableTripRow[] = [];
  const used = new Set<number>();
  const tripRows = db.prepare(`
    select t.pg_id, t.pattern, t.calendar, t.start_time, t.gtfs_id, f.key as feed_key
      from trip t join feed f on f.id = t.feed where t.pattern ${IN}`)
    .iterate(patterns) as Iterable<{ pg_id: string | null; pattern: number; calendar: number; start_time: number; gtfs_id: string; feed_key: string }>;
  for (const t of tripRows) {
    const key = o.keys.get(t.pattern);
    const c = calendars.get(t.calendar);
    if (key === undefined || !c) continue;
    const ref = stableRef(t.feed_key, t.gtfs_id);
    const id = o.byRef ? ref : (t.pg_id ?? undefined);
    if (id === undefined) continue;
    trips.push({ id, patternId: key, startTimeS: t.start_time, calendarId: c.id, ...(ref === undefined ? {} : { ref }) });
    used.add(t.calendar);
  }

  return {
    operatorId: o.operatorId, timezone: o.timezone, patterns: o.patterns, patternStops,
    trips, calendars: [...used].flatMap((id) => calendars.get(id) ?? []), holidays: [],
    ...(o.byRef ? { stopNames, routes: [...o.routes.values()] } : {}),
  };
}

/**
 * Imported operators' timetables for these followed stops (Postgres ids or
 * refs), one operator at a time: each is read from the file only when the
 * caller asks for the next, so the caller can index it and let its rows go.
 */
export function* operatorTimetables(db: DatabaseSync, stopIds: Iterable<string>): Generator<ImportedTimetable> {
  const fileStops = followedFileStops(db, stopIds);
  if (fileStops.size === 0) return;
  const operators = patternsByOperator(db, fileStops);
  for (const [id, o] of operators) {
    // Drop each operator's patterns once its timetable is out.
    operators.delete(id);
    yield operatorTimetable(db, o, fileStops);
  }
}

/** All operators' timetables for these followed stops at once (by operator Postgres id); alerts use `operatorTimetables`. */
export function timetablesForStops(db: DatabaseSync, stopIds: Iterable<string>): Map<string, ImportedTimetable> {
  const out = new Map<string, ImportedTimetable>();
  for (const t of operatorTimetables(db, stopIds)) out.set(t.operatorId, t);
  return out;
}
