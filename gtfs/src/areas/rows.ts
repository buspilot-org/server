/**
 * What the area files (server#95, docs/area-files.md) are built from, read
 * from the merged timetable file (server#173) and, for what can change
 * without a new feed version, from Postgres: the operator's slug and name,
 * and whether a route is shown (active, public) and its sort order. Those
 * Postgres values are part of the build id (timetables.ts), so a change to
 * them builds the files again.
 *
 * Row ids are the Postgres ids (`pg_id`), which follows and the live API use
 * until server#175; a row without one is left out.
 */
import type { DatabaseSync } from 'node:sqlite';
import type postgres from 'postgres';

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
  /** The repository the feed came from, and its metadata licence. */
  provider: { name: I18nText; url: string; licenceId: string };
}

/** feed.attribution as the gtfs service writes it (timetables.ts, like public.gtfs_attribution). */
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
  provider_name: I18nText;
  provider_url: string;
  provider_licence_id: string;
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

/** What the area files take from Postgres: can change without a new feed version. */
export interface AreaExtras {
  /** By operator id. */
  operators: ReadonlyMap<string, { slug: string; name: I18nText }>;
  /** By route id. */
  routes: ReadonlyMap<string, { shown: boolean; sortOrder: number }>;
}

/** The area extras of these imported operators. */
export async function readAreaExtras(sql: postgres.Sql, operatorIds: string[]): Promise<AreaExtras> {
  const [operators, routes] = await Promise.all([
    sql<{ id: string; slug: string; name: I18nText }[]>`
      select o.id, o.slug, o.name from public.operator o
       where o.id = any(${operatorIds}::uuid[]) and o.source = 'import' order by o.id`,
    sql<{ id: string; shown: boolean; sort_order: number }[]>`
      select r.id, r.active and coalesce(r.visibility, o.default_visibility) = 'public' as shown, r.sort_order
        from public.route r join public.operator o on o.id = r.operator_id
       where r.operator_id = any(${operatorIds}::uuid[]) order by r.id`,
  ]);
  return {
    operators: new Map(operators.map((o) => [o.id, { slug: o.slug, name: o.name }])),
    routes: new Map(routes.map((r) => [r.id, { shown: r.shown, sortOrder: r.sort_order }])),
  };
}

/** The extras in a fixed order, for the build id. */
export function extrasKey(extras: AreaExtras): unknown {
  const sorted = <T>(m: ReadonlyMap<string, T>): [string, T][] => [...m].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { operators: sorted(extras.operators), routes: sorted(extras.routes) };
}

interface FeedRow {
  id: number;
  key: string;
  pref_id: number | null;
  timezone: string;
  operator_pg_id: string;
  attribution: string | null;
}

const parse = (json: string | null): unknown => (json === null ? null : JSON.parse(json));
const text = (json: string | null): I18nText | null => parse(json) as I18nText | null;

/** The prefectures of the file's feeds that belong to an operator (null: a feed without one). */
export function areaPrefectures(db: DatabaseSync): (number | null)[] {
  return (db.prepare('select distinct pref_id from feed where operator_pg_id is not null order by pref_id').all() as { pref_id: number | null }[])
    .map((r) => r.pref_id);
}

/**
 * The area rows of the feeds filed under `prefId` (null: those without a
 * prefecture), by operator. An operator without Postgres extras (claimed or
 * deleted since) is left out.
 */
export function readAreaRows(db: DatabaseSync, extras: AreaExtras, prefId: number | null): Map<string, AreaOperatorRows> {
  const feeds = db.prepare(`select id, key, pref_id, timezone, operator_pg_id, attribution from feed
                             where operator_pg_id is not null and pref_id is ? order by id`).all(prefId) as unknown as FeedRow[];
  const q = {
    routes: db.prepare(`select pg_id, gtfs_id, name, short_name, color, text_color, route_type from route
                         where feed = ? and pg_id is not null`),
    stops: db.prepare('select pg_id, gtfs_id, name, lon, lat, platform_code from stop where feed = ? and pg_id is not null'),
    patterns: db.prepare(`select p.id, p.pg_id, r.pg_id as route_pg_id, p.direction from pattern p join route r on r.id = p.route
                           where p.feed = ? and r.pg_id is not null`),
    patternStops: db.prepare(`select ps.pattern, ps.seq, s.pg_id as stop_pg_id, ps.arrival, ps.departure
                                from pattern p join pattern_stop ps on ps.pattern = p.id join stop s on s.id = ps.stop
                               where p.feed = ? order by ps.pattern, ps.seq`),
    calendars: db.prepare('select id, pg_id, gtfs_id, weekdays, start_date, end_date from calendar where feed = ?'),
    exceptions: db.prepare(`select e.calendar, e.start_date, e.end_date, e.type from calendar_exception e join calendar c on c.id = e.calendar
                             where c.feed = ?`),
    trips: db.prepare(`select pg_id, gtfs_id, pattern, calendar, start_time, headsign from trip
                        where feed = ? and pg_id is not null`),
  };
  const by = new Map<string, AreaOperatorRows>();
  for (const f of feeds) {
    const op = extras.operators.get(f.operator_pg_id);
    if (!op) continue;
    let rows = by.get(f.operator_pg_id);
    if (!rows) by.set(f.operator_pg_id, rows = emptyAreaRows());
    const a = parse(f.attribution) as AttributionRow | null;
    rows.operator ??= {
      id: f.operator_pg_id, slug: op.slug, name: op.name, timezone: f.timezone, prefId: f.pref_id, feedKey: f.key,
      attribution: a ? attributionOf(a) : null, publisherHasRealtime: a?.publisher_has_realtime === true,
    };
    // Patterns and calendars by their id in the file (a pattern without a Postgres id still groups its trips).
    const patternId = (id: number, pgId: string | null): string => pgId ?? `file:${String(id)}`;
    const patternIds = new Map<number, string>();
    for (const r of q.routes.all(f.id) as { pg_id: string; gtfs_id: string; name: string; short_name: string | null; color: string | null; text_color: string | null; route_type: number }[]) {
      const x = extras.routes.get(r.pg_id);
      rows.routes.push({
        id: r.pg_id, gtfsId: r.gtfs_id, name: text(r.name) ?? {}, shortName: r.short_name, color: r.color, textColor: r.text_color,
        type: r.route_type, sortOrder: x?.sortOrder ?? 0, shown: x?.shown ?? false,
      });
    }
    for (const s of q.stops.all(f.id) as { pg_id: string; gtfs_id: string; name: string; lon: number; lat: number; platform_code: string | null }[]) {
      rows.stops.push({ id: s.pg_id, gtfsId: s.gtfs_id, name: text(s.name) ?? {}, lon: s.lon, lat: s.lat, platform: s.platform_code });
    }
    for (const p of q.patterns.all(f.id) as { id: number; pg_id: string | null; route_pg_id: string; direction: number | null }[]) {
      const id = patternId(p.id, p.pg_id);
      patternIds.set(p.id, id);
      rows.patterns.push({ id, routeId: p.route_pg_id, direction: p.direction, archived: false });
    }
    for (const ps of q.patternStops.all(f.id) as { pattern: number; seq: number; stop_pg_id: string | null; arrival: number; departure: number }[]) {
      const id = patternIds.get(ps.pattern);
      // A stop without a Postgres id: the pattern can't be shown (build.ts drops patterns with unknown stops).
      if (id !== undefined) rows.patternStops.push({ patternId: id, sequence: ps.seq, stopId: ps.stop_pg_id ?? '', arrivalS: ps.arrival, departureS: ps.departure });
    }
    const calendarIds = new Map<number, string>();
    for (const c of q.calendars.all(f.id) as { id: number; pg_id: string | null; gtfs_id: string; weekdays: number; start_date: string; end_date: string }[]) {
      const id = c.pg_id ?? `file:${String(c.id)}`;
      calendarIds.set(c.id, id);
      // Imported GTFS-JP calendars list holidays themselves.
      rows.calendars.push({ id, gtfsId: c.gtfs_id, weekdays: c.weekdays, start: c.start_date, end: c.end_date, skipNationalHolidays: false });
    }
    for (const e of q.exceptions.all(f.id) as { calendar: number; start_date: string; end_date: string; type: 'added' | 'removed' }[]) {
      const id = calendarIds.get(e.calendar);
      if (id !== undefined) rows.exceptions.push({ calendarId: id, start: e.start_date, end: e.end_date, type: e.type });
    }
    for (const t of q.trips.all(f.id) as { pg_id: string; gtfs_id: string; pattern: number; calendar: number; start_time: number; headsign: string | null }[]) {
      const pattern = patternIds.get(t.pattern);
      const calendar = calendarIds.get(t.calendar);
      if (pattern === undefined || calendar === undefined) continue;
      rows.trips.push({ id: t.pg_id, gtfsId: t.gtfs_id, patternId: pattern, calendarId: calendar, startS: t.start_time, headsign: text(t.headsign) });
    }
  }
  return by;
}
