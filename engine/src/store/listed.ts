/**
 * What the rider app's search shows of Office operators (server#113): the
 * rows for the listed area files (timetables/listed-build.ts). What is
 * listed is decided in the database only (private.search_scope); every query
 * here starts from it, so an unlisted route or its stops are never read.
 */
import type postgres from 'postgres';
import type { I18nText } from '../alerts/types.ts';

export interface ListedRoute {
  id: string; name: I18nText; shortName: string | null; color: string | null; textColor: string | null; type: number; sortOrder: number;
  fareKind: 'free' | 'flat' | 'varies' | null; fareYen: number | null;
}
export interface ListedStop { id: string; name: I18nText; lon: number; lat: number; platform: string | null }
export interface ListedPattern { id: string; routeId: string; direction: number | null; stops: { stopId: string; arrivalS: number; departureS: number }[] }
export interface ListedCalendar {
  id: string; weekdays: number; start: string; end: string;
  exceptions: { start: string; end: string; type: 'added' | 'removed' }[];
  /** National holidays in its period, if it skips them or runs on them. */
  holidays: string[];
  /** It runs on them whatever the weekday (土日祝); else it skips them. */
  runsOnHolidays: boolean;
}
export interface ListedTrip { id: string; patternId: string; calendarId: string; startS: number; headsign: I18nText | null }

/** One operator with everything of it that is listed. */
export interface ListedOperator {
  id: string; slug: string; name: I18nText; timezone: string;
  /** When the first of its trips leaves the scope because its timetable is over (ms); no row changes then (server#525). */
  shownUntil: number;
  routes: ListedRoute[]; stops: ListedStop[]; patterns: ListedPattern[]; calendars: ListedCalendar[]; trips: ListedTrip[];
}

/** The whole read; the caller gives up a little later (timetables/listed.ts), so no abandoned one stays open. */
const READ_TIMEOUT = '40s';

/** Rows by the operator that [of] names for them. */
function byOperator<T>(rows: readonly T[], of: (row: T) => string | undefined): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const id = of(row);
    if (id === undefined) continue;
    const list = out.get(id);
    if (list) list.push(row);
    else out.set(id, [row]);
  }
  return out;
}

/**
 * The listed operators among these (null: all), from one moment. One that is
 * not returned has nothing listed (any more). The same few queries however
 * many operators there are.
 */
export async function loadListedOperators(sql: postgres.Sql, operatorIds: readonly string[] | null): Promise<ListedOperator[]> {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await tx`select set_config('statement_timeout', '30s', true), set_config('transaction_timeout', ${READ_TIMEOUT}, true)`;
    const only = operatorIds === null ? tx`` : tx`and o.id = any(${[...operatorIds]}::uuid[])`;
    const operators = await tx<{ id: string; slug: string; name: I18nText; timezone: string }[]>`
      select o.id, o.slug, o.name, o.timezone from public.operator o
       where o.source = 'office' and o.listed_in_search ${only} order by o.id`;
    if (operators.length === 0) return [];
    const trips = await tx<{ operator_id: string; id: string; pattern_id: string; route_id: string; calendar_id: string; start_time: number; headsign: I18nText | null; shown_until: number }[]>`
      select o.id as operator_id, t.id, s.pattern_id, s.route_id, s.calendar_id, t.start_time, t.headsign,
             extract(epoch from s.shown_until)::float8 * 1000 as shown_until
        from unnest(${operators.map((o) => o.id)}::uuid[]) o(id)
       cross join lateral private.search_scope(o.id) s
        join public.trip t on t.id = s.trip_id`;
    if (trips.length === 0) return [];
    const operatorOf = (key: 'pattern_id' | 'route_id' | 'calendar_id'): Map<string, string> => new Map(trips.map((t) => [t[key], t.operator_id]));
    const ofRoute = operatorOf('route_id'), ofPattern = operatorOf('pattern_id'), ofCalendar = operatorOf('calendar_id');
    const routes = await tx<ListedRoute[]>`
      select r.id, r.name, r.short_name as "shortName", r.color, r.text_color as "textColor", r.route_type as type, r.sort_order as "sortOrder",
             r.fare_kind as "fareKind", r.fare_yen as "fareYen"
        from public.route r where r.id = any(${[...ofRoute.keys()]}::uuid[])`;
    const patterns = await tx<ListedPattern[]>`
      select p.id, p.route_id as "routeId", p.direction,
             coalesce((select jsonb_agg(jsonb_build_object('stopId', ps.stop_id, 'arrivalS', ps.arrival_offset, 'departureS', ps.departure_offset)
                                        order by ps.stop_sequence)
                         from public.pattern_stop ps where ps.pattern_id = p.id), '[]') as stops
        from public.trip_pattern p where p.id = any(${[...ofPattern.keys()]}::uuid[])`;
    const stops = await tx<ListedStop[]>`
      select s.id, s.name, extensions.st_x(s.location::extensions.geometry) as lon, extensions.st_y(s.location::extensions.geometry) as lat,
             s.platform_code as platform
        from public.stop s
       where s.id in (select ps.stop_id from public.pattern_stop ps where ps.pattern_id = any(${[...ofPattern.keys()]}::uuid[]))`;
    const calendars = await tx<ListedCalendar[]>`
      select c.id, c.weekdays, c.start_date::text as start, c.end_date::text as "end",
             coalesce((select jsonb_agg(jsonb_build_object('start', e.start_date, 'end', e.end_date, 'type', e.type) order by e.start_date, e.end_date)
                         from public.calendar_exception e where e.calendar_id = c.id), '[]') as exceptions,
             c.run_on_national_holidays as "runsOnHolidays",
             case when c.skip_national_holidays or c.run_on_national_holidays then
               coalesce((select jsonb_agg(h.date order by h.date) from public.national_holiday h where h.date between c.start_date and c.end_date), '[]')
             else '[]' end as holidays
        from public.service_calendar c where c.id = any(${[...ofCalendar.keys()]}::uuid[])`;
    const tripsOf = byOperator(trips, (t) => t.operator_id);
    const routesOf = byOperator(routes, (r) => ofRoute.get(r.id));
    const patternsOf = byOperator(patterns, (p) => ofPattern.get(p.id));
    const calendarsOf = byOperator(calendars, (c) => ofCalendar.get(c.id));
    const stopById = new Map(stops.map((s) => [s.id, s]));
    return operators.flatMap((o): ListedOperator[] => {
      const own = tripsOf.get(o.id);
      if (!own) return [];
      const served = patternsOf.get(o.id) ?? [];
      const stopIds = new Set(served.flatMap((p) => p.stops.map((s) => s.stopId)));
      return [{
        id: o.id, slug: o.slug, name: o.name, timezone: o.timezone,
        shownUntil: own.reduce((first, t) => Math.min(first, t.shown_until), Infinity),
        routes: routesOf.get(o.id) ?? [], patterns: served, calendars: calendarsOf.get(o.id) ?? [],
        stops: [...stopIds].flatMap((id) => stopById.get(id) ?? []),
        trips: own.map((t) => ({ id: t.id, patternId: t.pattern_id, calendarId: t.calendar_id, startS: t.start_time, headsign: t.headsign })),
      }];
    });
  });
}
