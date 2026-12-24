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
  /** National holidays in its period, if it skips them. */
  holidays: string[];
}
export interface ListedTrip { id: string; patternId: string; calendarId: string; startS: number; headsign: I18nText | null }

/** One operator with everything of it that is listed. */
export interface ListedOperator {
  id: string; slug: string; name: I18nText; timezone: string;
  routes: ListedRoute[]; stops: ListedStop[]; patterns: ListedPattern[]; calendars: ListedCalendar[]; trips: ListedTrip[];
}

/**
 * The listed operators among these (null: all), from one moment. One that is
 * not returned has nothing listed (any more).
 */
export async function loadListedOperators(sql: postgres.Sql, operatorIds: readonly string[] | null): Promise<ListedOperator[]> {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await tx`set local statement_timeout = '30s'`;
    const only = operatorIds === null ? tx`` : tx`and o.id = any(${[...operatorIds]}::uuid[])`;
    const operators = await tx<{ id: string; slug: string; name: I18nText; timezone: string }[]>`
      select o.id, o.slug, o.name, o.timezone from public.operator o
       where o.source = 'office' and o.listed_in_search ${only} order by o.id`;
    const out: ListedOperator[] = [];
    // One after the other: only the few operators that changed are read.
    for (const o of operators) {
      const trips = await tx<{ id: string; pattern_id: string; route_id: string; calendar_id: string; start_time: number; headsign: I18nText | null }[]>`
        select t.id, s.pattern_id, s.route_id, s.calendar_id, t.start_time, t.headsign
          from private.search_scope(${o.id}) s join public.trip t on t.id = s.trip_id`;
      if (trips.length === 0) continue;
      const ids = (key: 'pattern_id' | 'route_id' | 'calendar_id'): string[] => [...new Set(trips.map((t) => t[key]))];
      const patternIds = ids('pattern_id'), calendarIds = ids('calendar_id');
      const routes = await tx<ListedRoute[]>`
        select r.id, r.name, r.short_name as "shortName", r.color, r.text_color as "textColor", r.route_type as type, r.sort_order as "sortOrder",
               r.fare_kind as "fareKind", r.fare_yen as "fareYen"
          from public.route r where r.id = any(${ids('route_id')}::uuid[])`;
      const patterns = await tx<ListedPattern[]>`
        select p.id, p.route_id as "routeId", p.direction,
               coalesce((select jsonb_agg(jsonb_build_object('stopId', ps.stop_id, 'arrivalS', ps.arrival_offset, 'departureS', ps.departure_offset)
                                          order by ps.stop_sequence)
                           from public.pattern_stop ps where ps.pattern_id = p.id), '[]') as stops
          from public.trip_pattern p where p.id = any(${patternIds}::uuid[])`;
      const stops = await tx<ListedStop[]>`
        select s.id, s.name, extensions.st_x(s.location::extensions.geometry) as lon, extensions.st_y(s.location::extensions.geometry) as lat,
               s.platform_code as platform
          from public.stop s
         where s.id in (select ps.stop_id from public.pattern_stop ps where ps.pattern_id = any(${patternIds}::uuid[]))`;
      const calendars = await tx<ListedCalendar[]>`
        select c.id, c.weekdays, c.start_date::text as start, c.end_date::text as "end",
               coalesce((select jsonb_agg(jsonb_build_object('start', e.start_date, 'end', e.end_date, 'type', e.type) order by e.start_date, e.end_date)
                           from public.calendar_exception e where e.calendar_id = c.id), '[]') as exceptions,
               case when c.skip_national_holidays then
                 coalesce((select jsonb_agg(h.date order by h.date) from public.national_holiday h where h.date between c.start_date and c.end_date), '[]')
               else '[]' end as holidays
          from public.service_calendar c where c.id = any(${calendarIds}::uuid[])`;
      out.push({
        id: o.id, slug: o.slug, name: o.name, timezone: o.timezone,
        routes: [...routes], stops: [...stops], patterns: [...patterns], calendars: [...calendars],
        trips: trips.map((t) => ({ id: t.id, patternId: t.pattern_id, calendarId: t.calendar_id, startS: t.start_time, headsign: t.headsign })),
      });
    }
    return out;
  });
}
