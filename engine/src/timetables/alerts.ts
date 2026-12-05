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
 */
import type { DatabaseSync } from 'node:sqlite';
import { parseRef, stableRef } from '../ref.ts';
import type { CalendarRow, ImportedTimetable, TimetablePatternRow, TimetableStopRow, TimetableTripRow } from '../store/store.ts';

const IN = 'in (select value from json_each(?))';

type I18n = Record<string, string>;

interface Builder {
  operatorId: string;
  timezone: string;
  /** Keyed by ref: the feed has no rows. */
  byRef: boolean;
  patterns: TimetablePatternRow[];
  patternStops: TimetableStopRow[];
  trips: TimetableTripRow[];
  calendars: Map<number, CalendarRow>;
  stopNames: Map<string, I18n>;
  routes: Map<string, { id: string; name: I18n; shortName: string | null }>;
}

const parseName = (s: string | null): I18n => (s ? (JSON.parse(s) as I18n) : {});

/**
 * Imported operators' timetables (by operator Postgres id) for these followed
 * stops: Postgres ids (follows by row) or refs (follows by ref).
 */
export function timetablesForStops(db: DatabaseSync, stopIds: Iterable<string>): Map<string, ImportedTimetable> {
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
    const rows = db.prepare(`select id from stop where pg_id ${IN}`).all(JSON.stringify(pgIds)) as { id: number }[];
    for (const r of rows) fileStops.add(r.id);
  }
  if (fileStops.size === 0) return new Map();

  const patternRows = db.prepare(`
    select p.id, p.pg_id, p.key, r.pg_id as route_pg_id, r.gtfs_id as route_gtfs_id, r.name as route_name, r.short_name as route_short_name,
           f.key as feed_key, f.operator_pg_id, f.timezone
      from pattern p join route r on r.id = p.route join feed f on f.id = p.feed
     where p.id in (select distinct ps.pattern from pattern_stop ps where ps.stop ${IN})
       and f.operator_pg_id is not null`)
    .all(JSON.stringify([...fileStops])) as {
      id: number; pg_id: string | null; key: string; route_pg_id: string | null; route_gtfs_id: string; route_name: string; route_short_name: string | null;
      feed_key: string; operator_pg_id: string; timezone: string;
    }[];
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
  const out = new Map<string, Builder>();
  const patternOf = new Map<number, { key: string; b: Builder }>();
  for (const p of patternRows) {
    // Never mixed in one operator: the first feed decides.
    const byRef = !rowsOf(p.feed_key);
    if (!byRef && (p.pg_id === null || p.route_pg_id === null)) continue;
    let b = out.get(p.operator_pg_id);
    if (!b) {
      b = {
        operatorId: p.operator_pg_id, timezone: p.timezone, byRef, patterns: [], patternStops: [], trips: [], calendars: new Map(),
        stopNames: new Map(), routes: new Map(),
      };
      out.set(p.operator_pg_id, b);
    }
    if (b.byRef !== byRef) continue;
    const routeRef = stableRef(p.feed_key, p.route_gtfs_id);
    const routeId = byRef ? routeRef : p.route_pg_id;
    if (routeId === undefined || routeId === null) continue;
    const key = byRef ? `${p.feed_key}#pattern:${p.key}` : (p.pg_id ?? '');
    b.patterns.push({ id: key, routeId, ...(routeRef === undefined ? {} : { routeRef }) });
    if (byRef && !b.routes.has(routeId)) b.routes.set(routeId, { id: routeId, name: parseName(p.route_name), shortName: p.route_short_name });
    patternOf.set(p.id, { key, b });
  }
  if (patternOf.size === 0) return new Map();
  const patterns = JSON.stringify([...patternOf.keys()]);

  const stopRows = db.prepare(`
    select ps.pattern, ps.seq, ps.stop, s.pg_id as stop_pg_id, s.gtfs_id as stop_gtfs_id, s.name as stop_name, f.key as feed_key,
           ps.arrival, ps.departure
      from pattern_stop ps join stop s on s.id = ps.stop join feed f on f.id = s.feed
     where ps.pattern ${IN} order by ps.pattern, ps.seq`)
    .all(patterns) as {
      pattern: number; seq: number; stop: number; stop_pg_id: string | null; stop_gtfs_id: string; stop_name: string; feed_key: string;
      arrival: number; departure: number;
    }[];
  for (const s of stopRows) {
    const p = patternOf.get(s.pattern);
    if (!p) continue;
    const stopId = p.b.byRef ? stableRef(s.feed_key, s.stop_gtfs_id) : (s.stop_pg_id ?? undefined);
    if (p.b.byRef && stopId !== undefined && fileStops.has(s.stop) && !p.b.stopNames.has(stopId)) p.b.stopNames.set(stopId, parseName(s.stop_name));
    p.b.patternStops.push({
      patternId: p.key, sequence: s.seq, ...(stopId === undefined ? {} : { stopId }),
      arrivalOffsetS: s.arrival, departureOffsetS: s.departure,
    });
  }

  const calendarRows = db.prepare(`
    select c.id, c.pg_id, c.gtfs_id, f.key as feed_key, c.weekdays, c.start_date, c.end_date from calendar c join feed f on f.id = c.feed
     where c.id in (select t.calendar from trip t where t.pattern ${IN})`)
    .all(patterns) as { id: number; pg_id: string | null; gtfs_id: string; feed_key: string; weekdays: number; start_date: string; end_date: string }[];
  const calendars = new Map<number, CalendarRow>();
  for (const c of calendarRows) {
    const id = c.pg_id ?? `${c.feed_key}#calendar:${c.gtfs_id}`;
    calendars.set(c.id, { id, weekdays: c.weekdays, startDate: c.start_date, endDate: c.end_date, skipNationalHolidays: false, added: [], removed: [] });
  }
  if (calendars.size > 0) {
    const exceptions = db.prepare(`select calendar, start_date, end_date, type from calendar_exception where calendar ${IN} order by calendar, start_date`)
      .all(JSON.stringify([...calendars.keys()])) as { calendar: number; start_date: string; end_date: string; type: 'added' | 'removed' }[];
    for (const e of exceptions) calendars.get(e.calendar)?.[e.type].push({ start: e.start_date, end: e.end_date });
  }

  const tripRows = db.prepare(`
    select t.pg_id, t.pattern, t.calendar, t.start_time, t.gtfs_id, f.key as feed_key
      from trip t join feed f on f.id = t.feed where t.pattern ${IN}`)
    .all(patterns) as { pg_id: string | null; pattern: number; calendar: number; start_time: number; gtfs_id: string; feed_key: string }[];
  for (const t of tripRows) {
    const p = patternOf.get(t.pattern);
    const c = calendars.get(t.calendar);
    if (!p || !c) continue;
    const ref = stableRef(t.feed_key, t.gtfs_id);
    const id = p.b.byRef ? ref : (t.pg_id ?? undefined);
    if (id === undefined) continue;
    p.b.trips.push({ id, patternId: p.key, startTimeS: t.start_time, calendarId: c.id, ...(ref === undefined ? {} : { ref }) });
    p.b.calendars.set(t.calendar, c);
  }

  const result = new Map<string, ImportedTimetable>();
  for (const [id, b] of out) {
    result.set(id, {
      operatorId: b.operatorId, timezone: b.timezone, patterns: b.patterns, patternStops: b.patternStops,
      trips: b.trips, calendars: [...b.calendars.values()], holidays: [],
      ...(b.byRef ? { stopNames: b.stopNames, routes: [...b.routes.values()] } : {}),
    });
  }
  return result;
}
