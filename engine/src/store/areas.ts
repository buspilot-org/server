/**
 * Database reads for the area files (server#95, docs/area-files.md):
 * imported operators' timetables with what the rider app's offline search
 * needs (feed ids, readings, platform codes, calendars, prefecture).
 *
 * Loaded through ImportedRows (src/store/imported.ts): an operator's rows
 * only on the first load and when its import version changed, so a check
 * while nothing changed reads one short row. Only imported operators: Office
 * operators' public routes wait for the "listed in search" decision.
 *
 * Rows are loaded as they are; src/areas/build.ts keeps only what belongs
 * to an active, public route with trips.
 */
import type postgres from 'postgres';
import type { I18nText } from '../alerts/types.ts';
import type { Attribution } from '../live/types.ts';
import type { AttributionRow } from './live.ts';
import { attributionOf } from './live.ts';
import { groupInto } from './imported.ts';

type Tx = postgres.TransactionSql;

export interface AreaOperator {
  id: string;
  slug: string;
  name: I18nText;
  timezone: string;
  /** JIS prefecture code the provider files the feed under (null: unknown). */
  prefId: number | null;
  /** The feed's stable key (server#171); null until the gtfs service has set it. */
  feedKey: string | null;
  /** Null while the feed is excluded or gone, or has no active version: not shown. */
  attribution: Attribution | null;
  publisherHasRealtime: boolean;
}

export interface AreaRoute {
  id: string;
  gtfsId: string | null;
  name: I18nText;
  shortName: string | null;
  color: string | null;
  textColor: string | null;
  type: number;
  sortOrder: number;
  /** Active and public (its own visibility, else the operator's default). */
  shown: boolean;
}

export interface AreaStop {
  id: string;
  gtfsId: string | null;
  name: I18nText;
  lon: number;
  lat: number;
  platform: string | null;
}

export interface AreaPattern {
  id: string;
  routeId: string;
  direction: number | null;
  archived: boolean;
}

export interface AreaPatternStop {
  patternId: string;
  sequence: number;
  stopId: string;
  arrivalS: number;
  departureS: number;
}

export interface AreaCalendar {
  id: string;
  gtfsId: string | null;
  weekdays: number;
  start: string;
  end: string;
  skipNationalHolidays: boolean;
}

export interface AreaException {
  calendarId: string;
  start: string;
  end: string;
  type: 'added' | 'removed';
}

export interface AreaTrip {
  id: string;
  gtfsId: string | null;
  patternId: string;
  calendarId: string;
  startS: number;
  headsign: I18nText | null;
}

/** One imported operator's rows for the area files. */
export interface AreaOperatorRows {
  operator: AreaOperator | null;
  routes: AreaRoute[];
  stops: AreaStop[];
  patterns: AreaPattern[];
  patternStops: AreaPatternStop[];
  calendars: AreaCalendar[];
  exceptions: AreaException[];
  trips: AreaTrip[];
}

export const emptyAreaRows = (): AreaOperatorRows => ({
  operator: null, routes: [], stops: [], patterns: [], patternStops: [], calendars: [], exceptions: [], trips: [],
});

/** ImportedRows loader: the area rows of these imported operators, by operator. */
export async function loadAreaRows(tx: Tx, operatorIds: string[]): Promise<Map<string, AreaOperatorRows>> {
  const ids = operatorIds;
  const [operators, routes, stops, patterns, patternStops, calendars, exceptions, trips] = await Promise.all([
    tx<{
      id: string; slug: string; name: I18nText; timezone: string; pref_id: number | null; feed_key: string | null;
      attribution: (AttributionRow & { publisher_has_realtime: boolean | null }) | null;
    }[]>`
      select o.id, o.slug, o.name, o.timezone,
             -- The source behind the attribution (one per imported operator). Not in the
             -- version token: a feed re-filed under another prefecture moves with its next version.
             (select s.pref_id from public.gtfs_source s
               where s.operator_id = o.id and s.status not in ('excluded', 'gone') order by s.id limit 1) as pref_id,
             -- In the version token (imported.ts): a key set after the import reloads the rows.
             (select s.feed_key from public.gtfs_source s
               where s.operator_id = o.id order by s.feed_key nulls last, s.id limit 1) as feed_key,
             to_jsonb(a) as attribution
        from public.operator o left join public.gtfs_attribution a on a.operator_id = o.id
       where o.id = any(${ids}::uuid[]) and o.source = 'import'`,
    tx<{
      id: string; operator_id: string; gtfs_id: string | null; name: I18nText; short_name: string | null;
      color: string | null; text_color: string | null; route_type: number; sort_order: number; shown: boolean;
    }[]>`
      select r.id, r.operator_id, r.gtfs_id, r.name, r.short_name, r.color, r.text_color, r.route_type, r.sort_order,
             r.active and coalesce(r.visibility, o.default_visibility) = 'public' as shown
        from public.route r join public.operator o on o.id = r.operator_id
       where r.operator_id = any(${ids}::uuid[])`,
    tx<{ id: string; operator_id: string; gtfs_id: string | null; name: I18nText; lon: number; lat: number; platform_code: string | null }[]>`
      select s.id, s.operator_id, s.gtfs_id, s.name, s.platform_code,
             extensions.st_x(s.location::extensions.geometry) as lon,
             extensions.st_y(s.location::extensions.geometry) as lat
        from public.stop s
       where s.operator_id = any(${ids}::uuid[])`,
    tx<{ id: string; operator_id: string; route_id: string; direction: number | null; archived: boolean }[]>`
      select p.id, p.operator_id, p.route_id, p.direction, p.archived_at is not null as archived
        from public.trip_pattern p
       where p.operator_id = any(${ids}::uuid[])`,
    tx<{ pattern_id: string; stop_sequence: number; stop_id: string; arrival_offset: number; departure_offset: number }[]>`
      select ps.pattern_id, ps.stop_sequence, ps.stop_id, ps.arrival_offset, ps.departure_offset
        from public.pattern_stop ps
       where ps.operator_id = any(${ids}::uuid[])`,
    tx<{ id: string; operator_id: string; gtfs_id: string | null; weekdays: number; start_date: string; end_date: string; skip_national_holidays: boolean }[]>`
      select c.id, c.operator_id, c.gtfs_id, c.weekdays, c.start_date::text as start_date, c.end_date::text as end_date, c.skip_national_holidays
        from public.service_calendar c
       where c.operator_id = any(${ids}::uuid[])`,
    tx<{ operator_id: string; calendar_id: string; start_date: string; end_date: string; type: 'added' | 'removed' }[]>`
      select e.operator_id, e.calendar_id, e.start_date::text as start_date, e.end_date::text as end_date, e.type::text as type
        from public.calendar_exception e
       where e.operator_id = any(${ids}::uuid[])`,
    tx<{ id: string; gtfs_id: string | null; pattern_id: string; service_calendar_id: string; start_time: number; headsign: I18nText | null }[]>`
      select t.id, t.gtfs_id, t.pattern_id, t.service_calendar_id, t.start_time, t.headsign
        from public.trip t
       where t.operator_id = any(${ids}::uuid[])`,
  ]);
  const by = new Map<string, AreaOperatorRows>();
  const e = emptyAreaRows;
  groupInto(by, e, operators, (o) => o.id, (t, o) => {
    t.operator = {
      id: o.id, slug: o.slug, name: o.name, timezone: o.timezone, prefId: o.pref_id, feedKey: o.feed_key,
      attribution: o.attribution ? attributionOf(o.attribution) : null,
      publisherHasRealtime: o.attribution?.publisher_has_realtime === true,
    };
  });
  groupInto(by, e, routes, (r) => r.operator_id, (t, r) => t.routes.push({
    id: r.id, gtfsId: r.gtfs_id, name: r.name, shortName: r.short_name, color: r.color, textColor: r.text_color,
    type: r.route_type, sortOrder: r.sort_order, shown: r.shown,
  }));
  groupInto(by, e, stops, (s) => s.operator_id, (t, s) => t.stops.push({
    id: s.id, gtfsId: s.gtfs_id, name: s.name, lon: s.lon, lat: s.lat, platform: s.platform_code,
  }));
  groupInto(by, e, patterns, (p) => p.operator_id, (t, p) => t.patterns.push({ id: p.id, routeId: p.route_id, direction: p.direction, archived: p.archived }));
  // Pattern stops and trips by their pattern's operator (no operator_id column: saves bytes per load).
  const patternOperator = new Map(patterns.map((p) => [p.id, p.operator_id]));
  groupInto(by, e, patternStops, (p) => patternOperator.get(p.pattern_id), (t, p) => t.patternStops.push({
    patternId: p.pattern_id, sequence: p.stop_sequence, stopId: p.stop_id, arrivalS: p.arrival_offset, departureS: p.departure_offset,
  }));
  groupInto(by, e, calendars, (c) => c.operator_id, (t, c) => t.calendars.push({
    id: c.id, gtfsId: c.gtfs_id, weekdays: c.weekdays, start: c.start_date, end: c.end_date, skipNationalHolidays: c.skip_national_holidays,
  }));
  groupInto(by, e, exceptions, (x) => x.operator_id, (t, x) => t.exceptions.push({ calendarId: x.calendar_id, start: x.start_date, end: x.end_date, type: x.type }));
  groupInto(by, e, trips, (r) => patternOperator.get(r.pattern_id), (t, r) => t.trips.push({
    id: r.id, gtfsId: r.gtfs_id, patternId: r.pattern_id, calendarId: r.service_calendar_id, startS: r.start_time, headsign: r.headsign,
  }));
  return by;
}
