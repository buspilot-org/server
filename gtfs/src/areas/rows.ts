/**
 * What the area files (server#95, docs/area-files.md) are built from, read
 * from the merged timetable file (server#173), including what the merge took
 * from Postgres (extras.ts): the operator's slug and name, and whether a
 * route is shown (active, public) and its sort order.
 *
 * Row ids are refs for a feed without Postgres rows (every feed since
 * server#175), else the Postgres ids (`pg_id`) of an older file.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { FeedAccess } from '../access.ts';
import { refOf } from '../refs.ts';

export type I18nText = Record<string, string>;

/** Who published an imported operator's timetable (as the engine's live views give it). */
export interface Attribution {
  publisherName: string | null;
  publisherUrl: string | null;
  feedName: string | null;
  feedPageUrl: string | null;
  licenceId: string | null;
  licenceUrl: string | null;
  /** When the publisher last updated the timetable (ISO 8601, UTC). */
  asOf: string | null;
  timetableStartsOn: string | null;
  timetableEndsOn: string | null;
  /** When Buspilot fetched the file in use (ISO 8601, UTC); the ODPT guideline asks apps to show it (server#161). */
  obtainedAt: string | null;
  /** The source the feed came from (gtfs-data.jp, ODPT), and its catalogue licence if any. */
  provider: { name: I18nText; url: string; licenceId: string | null };
}

/** feed.attribution as the gtfs service writes it (timetables.ts). */
export interface AttributionRow {
  publisher_name: string | null;
  publisher_url: string | null;
  feed_name: string | null;
  feed_page_url: string | null;
  licence_id: string | null;
  licence_url: string | null;
  as_of: string | null;
  timetable_starts_on: string | null;
  timetable_ends_on: string | null;
  publisher_has_realtime?: boolean | null;
  obtained_at?: string | null;
  provider_name: I18nText;
  provider_url: string;
  provider_licence_id: string | null;
}

export function attributionOf(a: AttributionRow): Attribution {
  return {
    publisherName: a.publisher_name,
    publisherUrl: a.publisher_url,
    feedName: a.feed_name,
    feedPageUrl: a.feed_page_url,
    licenceId: a.licence_id,
    licenceUrl: a.licence_url,
    // jsonb gives timestamptz as text with an offset; keep it ISO 8601 in UTC.
    asOf: a.as_of ? new Date(a.as_of).toISOString() : null,
    timetableStartsOn: a.timetable_starts_on,
    timetableEndsOn: a.timetable_ends_on,
    obtainedAt: a.obtained_at ? new Date(a.obtained_at).toISOString() : null,
    provider: { name: a.provider_name, url: a.provider_url, licenceId: a.provider_licence_id },
  };
}

/**
 * Stable id of an imported row (server#171): `<feed key>:<GTFS id>`, the GTFS
 * id encoded like encodeURIComponent (as the engine's ref.ts).
 */
export function stableRef(feedKey: string | null | undefined, gtfsId: string | null | undefined): string | undefined {
  if (!feedKey || !gtfsId) return undefined;
  return `${feedKey}:${encodeURIComponent(gtfsId)}`;
}

export interface AreaOperator {
  id: string;
  slug: string;
  name: I18nText;
  timezone: string;
  /** JIS prefecture code the provider files the feed under (null: unknown). */
  prefId: number | null;
  /** The feed's stable key (server#171). */
  feedKey: string | null;
  /** Null: not shown. */
  attribution: Attribution | null;
  publisherHasRealtime: boolean;
  /** The fare of every ride in yen, when the feed has exactly one (server#111). */
  flatFare: number | null;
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
  /** Riders can't board / alight here (GTFS type 1; 2 and 3, by arrangement, count as allowed) (server#114). */
  noPickup?: boolean;
  noDropOff?: boolean;
  /** The stop's own headsign; null: the trip's. */
  headsign?: I18nText | null;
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

interface FeedRow {
  id: number;
  key: string;
  pref_id: number | null;
  timezone: string;
  operator_pg_id: string;
  flat_fare: number | null;
  attribution: string | null;
  operator_slug: string;
  operator_name: string;
  default_visibility: string | null;
}

const parse = (json: string | null): unknown => (json === null ? null : JSON.parse(json));
const text = (json: string | null): I18nText | null => parse(json) as I18nText | null;

/**
 * Which feeds go into the open or the restricted area files (server#217).
 * Anything not marked open counts as restricted.
 */
const ACCESS_SQL: Record<FeedAccess, string> = { open: "access = 'open'", restricted: "access <> 'open'" };

/** The prefectures of the file's feeds with this access that belong to an operator (null: a feed without one). */
export function areaPrefectures(db: DatabaseSync, access: FeedAccess): (number | null)[] {
  return (db.prepare(`select distinct pref_id from feed where operator_pg_id is not null and ${ACCESS_SQL[access]} order by pref_id`).all() as { pref_id: number | null }[])
    .map((r) => r.pref_id);
}

/**
 * The area rows of the feeds with this access filed under `prefId` (null: those without a
 * prefecture), by operator. An operator Postgres had no row for at the
 * merge (claimed or deleted since) is left out.
 *
 * A feed whose rows are in Postgres is keyed by their ids, as before. A
 * feed without rows (server#175: none of its stops has a Postgres id) is
 * keyed by refs (routes, stops, trips) and file ids (patterns, calendars),
 * and its routes are shown when its operator is public.
 */
export function readAreaRows(db: DatabaseSync, prefId: number | null, access: FeedAccess): Map<string, AreaOperatorRows> {
  const feeds = db.prepare(`select id, key, pref_id, timezone, operator_pg_id, flat_fare, attribution, operator_slug, operator_name, default_visibility from feed
                             where operator_pg_id is not null and operator_slug is not null and pref_id is ? and ${ACCESS_SQL[access]} order by id`).all(prefId) as unknown as FeedRow[];
  const q = {
    hasRows: db.prepare('select exists (select 1 from stop where feed = ? and pg_id is not null) as yes'),
    routes: db.prepare(`select pg_id, gtfs_id, name, short_name, color, text_color, route_type, visibility, active, sort_order from route
                         where feed = ?`),
    stops: db.prepare('select pg_id, gtfs_id, name, lon, lat, platform_code from stop where feed = ?'),
    patterns: db.prepare(`select p.id, p.pg_id, r.pg_id as route_pg_id, r.gtfs_id as route_gtfs_id, p.direction from pattern p join route r on r.id = p.route
                           where p.feed = ?`),
    patternStops: db.prepare(`select ps.pattern, ps.seq, s.pg_id as stop_pg_id, s.gtfs_id as stop_gtfs_id, ps.arrival, ps.departure,
                                     ps.pickup_type, ps.drop_off_type, ps.headsign
                                from pattern p join pattern_stop ps on ps.pattern = p.id join stop s on s.id = ps.stop
                               where p.feed = ? order by ps.pattern, ps.seq`),
    calendars: db.prepare('select id, pg_id, gtfs_id, weekdays, start_date, end_date from calendar where feed = ?'),
    exceptions: db.prepare(`select e.calendar, e.start_date, e.end_date, e.type from calendar_exception e join calendar c on c.id = e.calendar
                             where c.feed = ?`),
    trips: db.prepare('select pg_id, gtfs_id, pattern, calendar, start_time, headsign from trip where feed = ?'),
  };
  const by = new Map<string, AreaOperatorRows>();
  for (const f of feeds) {
    let rows = by.get(f.operator_pg_id);
    if (!rows) by.set(f.operator_pg_id, rows = emptyAreaRows());
    const a = parse(f.attribution) as AttributionRow | null;
    rows.operator ??= {
      id: f.operator_pg_id, slug: f.operator_slug, name: text(f.operator_name) ?? {}, timezone: f.timezone, prefId: f.pref_id, feedKey: f.key,
      attribution: a ? attributionOf(a) : null, publisherHasRealtime: a?.publisher_has_realtime === true,
      flatFare: f.flat_fare,
    };
    const byRef = (q.hasRows.get(f.id) as { yes: number }).yes !== 1;
    // A row's id: its ref in a feed without rows, else its Postgres id (none: left out).
    const idOf = (pgId: string | null, gtfsId: string): string | null => (byRef ? refOf(f.key, gtfsId) : pgId);
    // Patterns and calendars by their id in the file (a pattern without a Postgres id still groups its trips).
    const patternId = (id: number, pgId: string | null): string => pgId ?? `file:${String(id)}`;
    const patternIds = new Map<number, string>();
    for (const r of q.routes.all(f.id) as {
      pg_id: string | null; gtfs_id: string; name: string; short_name: string | null; color: string | null; text_color: string | null; route_type: number;
      visibility: string | null; active: number | null; sort_order: number | null;
    }[]) {
      const id = idOf(r.pg_id, r.gtfs_id);
      if (id === null) continue;
      // Shown: active and public (the route's own visibility, else the operator's default).
      // A feed without rows: every route, while its operator is public.
      const shown = byRef ? f.default_visibility === 'public' : r.active === 1 && (r.visibility ?? f.default_visibility) === 'public';
      rows.routes.push({
        id, gtfsId: r.gtfs_id, name: text(r.name) ?? {}, shortName: r.short_name, color: r.color, textColor: r.text_color,
        type: r.route_type, sortOrder: r.sort_order ?? 0, shown,
      });
    }
    for (const s of q.stops.all(f.id) as { pg_id: string | null; gtfs_id: string; name: string; lon: number; lat: number; platform_code: string | null }[]) {
      const id = idOf(s.pg_id, s.gtfs_id);
      if (id === null) continue;
      rows.stops.push({ id, gtfsId: s.gtfs_id, name: text(s.name) ?? {}, lon: s.lon, lat: s.lat, platform: s.platform_code });
    }
    for (const p of q.patterns.all(f.id) as { id: number; pg_id: string | null; route_pg_id: string | null; route_gtfs_id: string; direction: number | null }[]) {
      const routeId = idOf(p.route_pg_id, p.route_gtfs_id);
      if (routeId === null) continue;
      const id = patternId(p.id, byRef ? null : p.pg_id);
      patternIds.set(p.id, id);
      rows.patterns.push({ id, routeId, direction: p.direction, archived: false });
    }
    for (const ps of q.patternStops.all(f.id) as {
      pattern: number; seq: number; stop_pg_id: string | null; stop_gtfs_id: string; arrival: number; departure: number;
      pickup_type: number; drop_off_type: number; headsign: string | null;
    }[]) {
      const id = patternIds.get(ps.pattern);
      // A stop without an id: the pattern can't be shown (build.ts drops patterns with unknown stops).
      if (id !== undefined) {
        rows.patternStops.push({
          patternId: id, sequence: ps.seq, stopId: idOf(ps.stop_pg_id, ps.stop_gtfs_id) ?? '', arrivalS: ps.arrival, departureS: ps.departure,
          noPickup: ps.pickup_type === 1, noDropOff: ps.drop_off_type === 1, headsign: text(ps.headsign),
        });
      }
    }
    const calendarIds = new Map<number, string>();
    for (const c of q.calendars.all(f.id) as { id: number; pg_id: string | null; gtfs_id: string; weekdays: number; start_date: string; end_date: string }[]) {
      const id = (byRef ? null : c.pg_id) ?? `file:${String(c.id)}`;
      calendarIds.set(c.id, id);
      // Imported GTFS-JP calendars list holidays themselves.
      rows.calendars.push({ id, gtfsId: c.gtfs_id, weekdays: c.weekdays, start: c.start_date, end: c.end_date, skipNationalHolidays: false });
    }
    for (const e of q.exceptions.all(f.id) as { calendar: number; start_date: string; end_date: string; type: 'added' | 'removed' }[]) {
      const id = calendarIds.get(e.calendar);
      if (id !== undefined) rows.exceptions.push({ calendarId: id, start: e.start_date, end: e.end_date, type: e.type });
    }
    for (const t of q.trips.all(f.id) as { pg_id: string | null; gtfs_id: string; pattern: number; calendar: number; start_time: number; headsign: string | null }[]) {
      const id = idOf(t.pg_id, t.gtfs_id);
      const pattern = patternIds.get(t.pattern);
      const calendar = calendarIds.get(t.calendar);
      if (id === null || pattern === undefined || calendar === undefined) continue;
      rows.trips.push({ id, gtfsId: t.gtfs_id, patternId: pattern, calendarId: calendar, startS: t.start_time, headsign: text(t.headsign) });
    }
  }
  return by;
}
