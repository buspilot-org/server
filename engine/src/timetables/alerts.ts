/**
 * Timetables for timetable-based alerts (server#94) from the timetable file
 * (server#173): only the patterns that pass a followed stop, with their
 * trips and calendars, so the engine no longer holds every imported
 * timetable in memory. The rows carry Postgres ids (`pg_id`), which follows
 * still use until server#174.
 *
 * Imports never skip national holidays (their files list them), so there
 * are no holidays to add.
 */
import type { DatabaseSync } from 'node:sqlite';
import { stableRef } from '../ref.ts';
import type { CalendarRow, ImportedTimetable, TimetablePatternRow, TimetableStopRow, TimetableTripRow } from '../store/store.ts';

const IN = 'in (select value from json_each(?))';

interface Builder {
  operatorId: string;
  timezone: string;
  patterns: TimetablePatternRow[];
  patternStops: TimetableStopRow[];
  trips: TimetableTripRow[];
  calendars: Map<number, CalendarRow>;
}

/** Imported operators' timetables (by operator Postgres id) for these followed stops (Postgres ids). */
export function timetablesForStops(db: DatabaseSync, stopIds: Iterable<string>): Map<string, ImportedTimetable> {
  const stops = JSON.stringify([...new Set(stopIds)]);
  const patternRows = db.prepare(`
    select p.id, p.pg_id, r.pg_id as route_pg_id, r.gtfs_id as route_gtfs_id, f.key as feed_key, f.operator_pg_id, f.timezone
      from pattern p join route r on r.id = p.route join feed f on f.id = p.feed
     where p.id in (select distinct ps.pattern from pattern_stop ps join stop s on s.id = ps.stop where s.pg_id ${IN})
       and p.pg_id is not null and r.pg_id is not null and f.operator_pg_id is not null`)
    .all(stops) as { id: number; pg_id: string; route_pg_id: string; route_gtfs_id: string; feed_key: string; operator_pg_id: string; timezone: string }[];
  const out = new Map<string, Builder>();
  const patternOf = new Map<number, { pgId: string; b: Builder }>();
  for (const p of patternRows) {
    let b = out.get(p.operator_pg_id);
    if (!b) {
      b = { operatorId: p.operator_pg_id, timezone: p.timezone, patterns: [], patternStops: [], trips: [], calendars: new Map() };
      out.set(p.operator_pg_id, b);
    }
    const routeRef = stableRef(p.feed_key, p.route_gtfs_id);
    b.patterns.push({ id: p.pg_id, routeId: p.route_pg_id, ...(routeRef === undefined ? {} : { routeRef }) });
    patternOf.set(p.id, { pgId: p.pg_id, b });
  }
  if (patternOf.size === 0) return new Map();
  const patterns = JSON.stringify([...patternOf.keys()]);

  const stopRows = db.prepare(`
    select ps.pattern, ps.seq, s.pg_id as stop_pg_id, ps.arrival, ps.departure
      from pattern_stop ps join stop s on s.id = ps.stop
     where ps.pattern ${IN} order by ps.pattern, ps.seq`)
    .all(patterns) as { pattern: number; seq: number; stop_pg_id: string | null; arrival: number; departure: number }[];
  for (const s of stopRows) {
    const p = patternOf.get(s.pattern);
    if (!p) continue;
    p.b.patternStops.push({
      patternId: p.pgId, sequence: s.seq, ...(s.stop_pg_id === null ? {} : { stopId: s.stop_pg_id }),
      arrivalOffsetS: s.arrival, departureOffsetS: s.departure,
    });
  }

  const calendarRows = db.prepare(`
    select c.id, c.pg_id, c.weekdays, c.start_date, c.end_date from calendar c
     where c.id in (select t.calendar from trip t where t.pattern ${IN}) and c.pg_id is not null`)
    .all(patterns) as { id: number; pg_id: string; weekdays: number; start_date: string; end_date: string }[];
  const calendars = new Map<number, CalendarRow>();
  for (const c of calendarRows) {
    calendars.set(c.id, { id: c.pg_id, weekdays: c.weekdays, startDate: c.start_date, endDate: c.end_date, skipNationalHolidays: false, added: [], removed: [] });
  }
  if (calendars.size > 0) {
    const exceptions = db.prepare(`select calendar, start_date, end_date, type from calendar_exception where calendar ${IN} order by calendar, start_date`)
      .all(JSON.stringify([...calendars.keys()])) as { calendar: number; start_date: string; end_date: string; type: 'added' | 'removed' }[];
    for (const e of exceptions) calendars.get(e.calendar)?.[e.type].push({ start: e.start_date, end: e.end_date });
  }

  const tripRows = db.prepare(`
    select t.pg_id, t.pattern, t.calendar, t.start_time, t.gtfs_id, f.key as feed_key
      from trip t join feed f on f.id = t.feed where t.pattern ${IN} and t.pg_id is not null`)
    .all(patterns) as { pg_id: string; pattern: number; calendar: number; start_time: number; gtfs_id: string; feed_key: string }[];
  for (const t of tripRows) {
    const p = patternOf.get(t.pattern);
    const c = calendars.get(t.calendar);
    if (!p || !c) continue;
    const ref = stableRef(t.feed_key, t.gtfs_id);
    p.b.trips.push({ id: t.pg_id, patternId: p.pgId, startTimeS: t.start_time, calendarId: c.id, ...(ref === undefined ? {} : { ref }) });
    p.b.calendars.set(t.calendar, c);
  }

  const result = new Map<string, ImportedTimetable>();
  for (const [id, b] of out) {
    result.set(id, {
      operatorId: b.operatorId, timezone: b.timezone, patterns: b.patterns, patternStops: b.patternStops,
      trips: b.trips, calendars: [...b.calendars.values()], holidays: [],
    });
  }
  return result;
}
