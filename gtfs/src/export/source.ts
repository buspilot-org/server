/**
 * Reads what an operator publishes (server#44). Which routes and trips that
 * is, is decided in the database only (private.gtfs_export_scope); every
 * query here starts from it.
 */
import type postgres from 'postgres';

/** A text per language, as stored: {"ja": …, "en": …, "ja-Hrkt": …}. */
export type Names = Record<string, string>;

export interface ExportSource {
  operator: { id: string; name: Names; timezone: string };
  publication: { licence: string; corporateNumber: string | null; website: string | null; phone: string | null; contactEmail: string | null };
  /** First and last day of the feed (yyyy-mm-dd). */
  from: string;
  to: string;
  /** The last day the national holidays are filled in for. */
  holidaysTo: string | null;
  routes: { id: string; gtfsId: string | null; name: Names; shortName: string | null; color: string | null; textColor: string | null; type: number; fareKind: 'free' | 'flat' | 'varies' | null; fareYen: number | null }[];
  stops: { id: string; gtfsId: string | null; name: Names; lat: number; lon: number; platformCode: string | null }[];
  shapes: { id: string; gtfsId: string | null; points: { lat: number; lon: number; dist: number }[] }[];
  patterns: { id: string; name: string; direction: number | null; stops: { sequence: number; stopId: string; arrival: number; departure: number; dist: number | null }[] }[];
  calendars: { id: string; gtfsId: string | null; name: string; weekdays: number; startDate: string; endDate: string }[];
  /** Days a calendar runs, or would by its weekdays alone. */
  days: { calendarId: string; day: string; regular: boolean; runs: boolean }[];
  trips: { id: string; gtfsId: string | null; patternId: string; routeId: string; calendarId: string; shapeId: string | null; startTime: number; headsign: Names | null }[];
}

/**
 * How long a feed is valid from the day it is built. Also in
 * public.gtfs_export_preview(), which shows staff what is in the file.
 */
export const FEED_DAYS = 90;

/**
 * One consistent picture of the operator's public timetable, or null when
 * there is no such operator or it never saved its publishing settings.
 */
export async function readExportSource(sql: postgres.Sql, operatorId: string, now = new Date()): Promise<ExportSource | null> {
  const source = await sql.begin('isolation level repeatable read read only', async (tx): Promise<ExportSource | null> => {
    // From yesterday: last night's trips after midnight belong to its service day.
    const [head] = await tx<{
      id: string; name: Names; timezone: string; licence: string; corporate_number: string | null; website: string | null;
      phone: string | null; contact_email: string | null; from: string; to: string; holidays_to: string | null;
    }[]>`
      select o.id, o.name, o.timezone, g.licence, g.corporate_number, g.website, g.phone, g.contact_email,
             (d.today - 1)::text as "from", (d.today + ${FEED_DAYS}::integer)::text as "to",
             (select (date_trunc('year', max(h.date)) + interval '1 year - 1 day')::date::text from public.national_holiday h) as holidays_to
        from public.operator o
        join public.gtfs_publication g on g.operator_id = o.id
        cross join lateral (select (${now.toISOString()}::timestamptz at time zone o.timezone)::date as today) d
       where o.id = ${operatorId}`;
    if (!head) return null;

    const trips = await tx<ExportSource['trips']>`
      select t.id, t.gtfs_id as "gtfsId", s.pattern_id as "patternId", s.route_id as "routeId", s.calendar_id as "calendarId",
             s.shape_id as "shapeId", t.start_time as "startTime", t.headsign
        from private.gtfs_export_scope(${operatorId}) s
        join public.trip t on t.id = s.trip_id
       order by t.start_time, t.id`;
    const ids = (key: 'patternId' | 'routeId' | 'calendarId' | 'shapeId'): string[] =>
      [...new Set(trips.map((t) => t[key]).filter((v) => v !== null))];
    const patternIds = ids('patternId');

    const routes = await tx<ExportSource['routes']>`
      select id, gtfs_id as "gtfsId", name, short_name as "shortName", color, text_color as "textColor", route_type as type,
             fare_kind as "fareKind", fare_yen as "fareYen"
        from public.route where id = any(${ids('routeId')}::uuid[]) order by sort_order, id`;
    const stops = await tx<ExportSource['stops']>`
      select s.id, s.gtfs_id as "gtfsId", s.name, extensions.st_y(s.location::extensions.geometry) as lat,
             extensions.st_x(s.location::extensions.geometry) as lon, s.platform_code as "platformCode"
        from public.stop s
       where s.id in (select ps.stop_id from public.pattern_stop ps where ps.pattern_id = any(${patternIds}::uuid[]))
       order by s.id`;
    const patterns = await tx<ExportSource['patterns']>`
      select p.id, p.name, p.direction,
             coalesce((select jsonb_agg(jsonb_build_object('sequence', ps.stop_sequence, 'stopId', ps.stop_id,
                         'arrival', ps.arrival_offset, 'departure', ps.departure_offset, 'dist', ps.dist_along_shape)
                         order by ps.stop_sequence)
                from public.pattern_stop ps where ps.pattern_id = p.id), '[]') as stops
        from public.trip_pattern p where p.id = any(${patternIds}::uuid[]) order by p.id`;
    // Metres along the line, measured like pattern_stop.dist_along_shape.
    const shapes = await tx<ExportSource['shapes']>`
      select q.id, q.gtfs_id as "gtfsId",
             jsonb_agg(jsonb_build_object('lat', q.lat, 'lon', q.lon, 'dist', q.dist) order by q.n) as points
        from (
          select w.id, w.gtfs_id, w.n, extensions.st_y(w.geom) as lat, extensions.st_x(w.geom) as lon,
                 sum(coalesce(extensions.st_distance(w.geom::extensions.geography, w.before::extensions.geography), 0))
                   over (partition by w.id order by w.n) as dist
            from (
              select h.id, h.gtfs_id, (d.dp).path[1] as n, (d.dp).geom as geom,
                     lag((d.dp).geom) over (partition by h.id order by (d.dp).path[1]) as before
                from public.shape h
                cross join lateral (select extensions.st_dumppoints(h.geom::extensions.geometry) as dp) d
               where h.id = any(${ids('shapeId')}::uuid[])
            ) w
        ) q
       group by q.id, q.gtfs_id order by q.id`;
    const calendars = await tx<ExportSource['calendars']>`
      select id, gtfs_id as "gtfsId", name, weekdays, start_date::text as "startDate", end_date::text as "endDate"
        from public.service_calendar where id = any(${ids('calendarId')}::uuid[]) order by id`;
    const days = await tx<ExportSource['days']>`
      select calendar_id as "calendarId", day::text as day, regular, runs
        from private.gtfs_export_days(${operatorId}, ${head.from}::date, ${head.to}::date) order by calendar_id, day`;

    return {
      operator: { id: head.id, name: head.name, timezone: head.timezone },
      publication: { licence: head.licence, corporateNumber: head.corporate_number, website: head.website, phone: head.phone, contactEmail: head.contact_email },
      from: head.from, to: head.to, holidaysTo: head.holidays_to,
      routes: [...routes], stops: [...stops], shapes: [...shapes], patterns: [...patterns], calendars: [...calendars], days: [...days], trips: [...trips],
    };
  });
  return source;
}
