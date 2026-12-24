/**
 * An operator's public timetable → GTFS-JP 4.0 files (server#44, internal
 * concept/gtfs-design.md §2, §3, §5). Pure: the same source gives the same
 * files.
 *
 * The checks here are about our data, in codes Office turns into plain words
 * ("stop X has no reading"). The rules of the standards are the validators'
 * job (validate.ts), on the finished zip.
 */
import type { ExportSource, Names } from './timetable.ts';
import type { Cell } from './write-csv.ts';
import { cellText, writeCsv } from './write-csv.ts';

export type ProblemCode =
  | 'operator-no-japanese-name' | 'no-website' | 'no-trips' | 'no-trips-soon' | 'holidays-missing'
  | 'stop-no-japanese-name' | 'stop-no-reading' | 'stop-no-english-name'
  | 'route-no-japanese-name' | 'route-no-english-name' | 'route-no-fare'
  | 'trip-no-japanese-destination' | 'pattern-too-short' | 'pattern-time-backwards';

export interface Problem {
  code: ProblemCode;
  /** error: nothing is published; warning: published, worth fixing. */
  severity: 'error' | 'warning';
  /** The row Office opens to fix it. */
  id?: string;
  /** Its name as staff know it. */
  name?: string;
  /** How many trips have it, where one problem stands for several (the id is the first). */
  trips?: number;
}

/**
 * What the engine needs to write GTFS-Realtime for this file (server#45): the
 * ids in it by the ids of the rows. Saved with the stored file, because the
 * timetable in the database may be newer than that. Read by the engine; a
 * change that it can't read needs a new `v`.
 */
export interface RealtimeIndex {
  v: 1;
  /** Route: route_id. */
  routes: Record<string, string>;
  /** Pattern: stop_sequence, stop_id and the stop's row, in order. */
  patterns: Record<string, [number, string, string][]>;
  /** Calendar: the days it runs in the file (yyyy-mm-dd). */
  calendars: Record<string, string[]>;
  /** Trip: trip_id, then the rows of its route, pattern and calendar. */
  trips: Record<string, [string, string, string, string]>;
}

export interface BuiltFeed {
  files: Map<string, string>;
  problems: Problem[];
  /** Every route's fare varies: GTFS-JP then needs no fare_attributes.txt. */
  withoutFares: boolean;
  /** The routes in the file: those with a trip that runs in its days. */
  routeIds: string[];
  realtime: RealtimeIndex;
}

const WEEK = 7;

const compact = (day: string): string => day.replaceAll('-', '');

/** Seconds from the start of the service day → HH:MM:SS, past 24:00 too. */
export function gtfsTime(seconds: number): string {
  const two = (n: number): string => String(Math.floor(n)).padStart(2, '0');
  return `${two(seconds / 3600)}:${two((seconds % 3600) / 60)}:${two(seconds % 60)}`;
}

/** Black or white, whichever reads better on the colour (WCAG luminance). */
export function textColorOn(color: string): string {
  const [r = 0, g = 0, b = 0] = [0, 2, 4].map((i) => {
    const c = parseInt(color.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (l + 0.05) >= (l + 0.05) / 0.05 ? 'FFFFFF' : '000000';
}

/** Language tags as they are written officially (ja-hrkt → ja-Hrkt), blank texts and unknown tags left out. */
function tidy(names: Names): Names {
  const out: Names = {};
  for (const [key, value] of Object.entries(names)) {
    let tag: string | undefined;
    try { [tag] = Intl.getCanonicalLocales(key); } catch { continue; }
    if (tag !== undefined && value.trim() !== '') out[tag] ??= value.trim();
  }
  return out;
}
const isBlank = (names: Names): boolean => Object.values(names).every((v) => v.trim() === '');
const text = (names: Names | null, language: string): string => names?.[language] ?? '';
/** The id in the feed: the source's own where there is one. */
const feedId = (row: { id: string; gtfsId: string | null }): string => cellText(row.gtfsId ?? '') || row.id;
/** The name staff see: Japanese, else whatever there is. */
const label = (names: Names): string => text(names, 'ja') || text(names, 'en') || (Object.values(names)[0] ?? '');
/** Written with Japanese characters, so readers need a reading. */
const needsReading = (s: string): boolean => /[^\p{ASCII}]/u.test(s);

/**
 * Distances along the shape for stop_times.txt, or null when they can't be
 * used: one is missing, or they don't grow from stop to stop.
 */
function distances(stops: { dist: number | null }[], length: number): number[] | null {
  const out: number[] = [];
  for (const s of stops) {
    if (s.dist === null) return null;
    const d = Math.round(Math.min(s.dist, length) * 10) / 10;
    const last = out.at(-1);
    if (last !== undefined && d <= last) return null;
    out.push(d);
  }
  return out;
}

export function buildFeed(raw: ExportSource, version: string): BuiltFeed {
  const source: ExportSource = {
    ...raw,
    operator: { ...raw.operator, name: tidy(raw.operator.name) },
    routes: raw.routes.map((r) => ({ ...r, name: tidy(r.name) })),
    stops: raw.stops.map((s) => ({ ...s, name: tidy(s.name) })),
    trips: raw.trips.map((t) => ({ ...t, headsign: t.headsign === null || isBlank(t.headsign) ? null : tidy(t.headsign) })),
  };
  const problems: Problem[] = [];
  const problem = (code: ProblemCode, severity: Problem['severity'], row?: { id: string; name: string }): void => {
    problems.push({ code, severity, ...row });
  };
  const { operator, publication } = source;
  const website = publication.website ?? '';
  if (text(operator.name, 'ja') === '') problem('operator-no-japanese-name', 'error');
  if (website === '') problem('no-website', 'error');
  if (source.holidaysTo === null || source.holidaysTo < source.to) problem('holidays-missing', 'error');

  const translations: Cell[][] = [];
  const translate = (table: string, field: string, recordId: string, names: Names): void => {
    for (const language of Object.keys(names).sort()) {
      const value = text(names, language);
      if (language !== 'ja' && value !== '') translations.push([table, field, language, value, recordId]);
    }
  };

  // Trips on calendars that run in the feed's days, on patterns a rider can
  // use. A timetable that isn't in the file can't block it.
  const running = new Set(source.days.filter((d) => d.runs).map((d) => d.calendarId));
  const inUse = new Set(source.trips.filter((t) => running.has(t.calendarId)).map((t) => t.patternId));
  const patterns = new Map<string, ExportSource['patterns'][number]>();
  for (const p of source.patterns.filter((x) => inUse.has(x.id))) {
    const row = { id: p.id, name: p.name };
    if (p.stops.length < 2) { problem('pattern-too-short', 'warning', row); continue; }
    if (p.stops.some((s, i) => s.arrival < (p.stops[i - 1]?.departure ?? 0))) problem('pattern-time-backwards', 'error', row);
    patterns.set(p.id, p);
  }
  const trips = source.trips.filter((t) => patterns.has(t.patternId) && running.has(t.calendarId));
  const used = {
    routes: new Set(trips.map((t) => t.routeId)),
    calendars: new Set(trips.map((t) => t.calendarId)),
    shapes: new Set(trips.map((t) => t.shapeId)),
    stops: new Set(trips.flatMap((t) => patterns.get(t.patternId)?.stops.map((s) => s.stopId) ?? [])),
  };
  if (trips.length === 0) problem('no-trips', 'error');
  else {
    const soon = new Date(`${source.from}T00:00:00Z`);
    soon.setUTCDate(soon.getUTCDate() + WEEK);
    const until = soon.toISOString().slice(0, 10);
    if (!source.days.some((d) => d.runs && d.day > source.from && d.day <= until && used.calendars.has(d.calendarId))) problem('no-trips-soon', 'warning');
  }

  const agencyId = publication.corporateNumber ?? operator.id;
  const agencyName = text(operator.name, 'ja');
  translate('agency', 'agency_name', agencyId, operator.name);

  const stopId = new Map(source.stops.map((s) => [s.id, feedId(s)]));
  const stops: Cell[][] = [];
  for (const s of source.stops.filter((r) => used.stops.has(r.id))) {
    const row = { id: s.id, name: label(s.name) };
    const ja = text(s.name, 'ja');
    if (ja === '') problem('stop-no-japanese-name', 'error', row);
    else if (needsReading(ja) && text(s.name, 'ja-Hrkt') === '') problem('stop-no-reading', 'error', row);
    if (text(s.name, 'en') === '') problem('stop-no-english-name', 'warning', row);
    stops.push([feedId(s), ja, s.lat.toFixed(6), s.lon.toFixed(6), 0, s.platformCode]);
    translate('stops', 'stop_name', feedId(s), s.name);
  }

  const routeId = new Map(source.routes.map((r) => [r.id, feedId(r)]));
  const routes: Cell[][] = [];
  const fares = new Set<number>();
  const fareRules: Cell[][] = [];
  for (const r of source.routes.filter((x) => used.routes.has(x.id))) {
    const id = feedId(r);
    const row = { id: r.id, name: label(r.name) };
    if (text(r.name, 'ja') === '') problem('route-no-japanese-name', 'error', row);
    if (text(r.name, 'en') === '') problem('route-no-english-name', 'warning', row);
    if (r.fareKind === null) problem('route-no-fare', 'error', row);
    else if (r.fareKind !== 'varies') {
      const yen = r.fareKind === 'free' ? 0 : (r.fareYen ?? 0);
      fares.add(yen);
      fareRules.push([`fare-${String(yen)}`, id]);
    }
    // GTFS-JP: both colours or neither.
    const textColor = r.color === null ? null : (r.textColor ?? textColorOn(r.color));
    routes.push([id, agencyId, r.shortName, text(r.name, 'ja'), r.type, r.color, textColor]);
    translate('routes', 'route_long_name', id, r.name);
  }

  const shapes: Cell[][] = [];
  const shapeId = new Map<string, string>();
  const shapeLength = new Map<string, number>();
  for (const h of source.shapes.filter((x) => used.shapes.has(x.id))) {
    const id = feedId(h);
    shapeId.set(h.id, id);
    shapeLength.set(h.id, h.points.at(-1)?.dist ?? 0);
    h.points.forEach((p, i) => shapes.push([id, p.lat.toFixed(6), p.lon.toFixed(6), i + 1, p.dist.toFixed(1)]));
  }

  const serviceId = new Map(source.calendars.map((c) => [c.id, feedId(c)]));
  const calendar: Cell[][] = [];
  for (const c of source.calendars.filter((x) => used.calendars.has(x.id))) {
    const start = c.startDate > source.from ? c.startDate : source.from;
    const end = c.endDate < source.to ? c.endDate : source.to;
    // Outside the feed's days: it runs on added days only (calendar_dates.txt).
    if (start > end) continue;
    calendar.push([feedId(c), ...Array.from({ length: 7 }, (_, i) => (c.weekdays >> i) & 1), compact(start), compact(end)]);
  }
  const calendarDates = source.days
    .filter((d) => used.calendars.has(d.calendarId) && d.regular !== d.runs)
    .map((d): Cell[] => [serviceId.get(d.calendarId) ?? '', compact(d.day), d.runs ? 1 : 2]);

  const stopNames = new Map(source.stops.map((s) => [s.id, s.name]));
  /** Where the bus says it goes; without a text, its last stop, unless it ends where it began. */
  const destination = (t: ExportSource['trips'][number], p: ExportSource['patterns'][number]): Names | null => {
    if (t.headsign !== null) return t.headsign;
    const last = p.stops.at(-1)?.stopId;
    return last === undefined || last === p.stops[0]?.stopId ? null : (stopNames.get(last) ?? null);
  };
  /** Destinations without Japanese text, each reported once with its number of trips. */
  const unnamed = new Map<string, Problem>();
  const tripRows: Cell[][] = [];
  const stopTimes: Cell[][] = [];
  for (const t of trips) {
    const p = patterns.get(t.patternId);
    if (!p) continue;
    const id = feedId(t);
    const heading = destination(t, p);
    const headsign = text(heading, 'ja');
    // Never another place instead: the trip goes out without a destination.
    if (heading !== null && heading === t.headsign && headsign === '') {
      const name = label(heading);
      const known = unnamed.get(name);
      if (known) known.trips = (known.trips ?? 1) + 1;
      else unnamed.set(name, { code: 'trip-no-japanese-destination', severity: 'warning', id: t.id, name, trips: 1 });
    }
    tripRows.push([routeId.get(t.routeId) ?? '', serviceId.get(t.calendarId) ?? '', id, headsign, p.direction, t.shapeId === null ? null : (shapeId.get(t.shapeId) ?? null)]);
    if (heading !== null && headsign !== '') translate('trips', 'trip_headsign', id, heading);
    const dist = t.shapeId === null ? null : distances(p.stops, shapeLength.get(t.shapeId) ?? 0);
    p.stops.forEach((s, i) => stopTimes.push([
      id, gtfsTime(t.startTime + s.arrival), gtfsTime(t.startTime + s.departure), stopId.get(s.stopId) ?? '', s.sequence, dist?.[i]?.toFixed(1) ?? null,
    ]));
  }

  const files = new Map<string, string>();
  const add = (name: string, header: string[], rows: Cell[][]): void => { files.set(name, writeCsv(header, rows)); };
  add('feed_info.txt',
    ['feed_publisher_name', 'feed_publisher_url', 'feed_lang', 'feed_start_date', 'feed_end_date', 'feed_version', 'feed_contact_email'],
    [[agencyName, website, 'ja', compact(source.from), compact(source.to), version, publication.contactEmail]]);
  add('agency.txt', ['agency_id', 'agency_name', 'agency_url', 'agency_timezone', 'agency_lang', 'agency_phone'],
    [[agencyId, agencyName, website, operator.timezone, 'ja', publication.phone]]);
  add('stops.txt', ['stop_id', 'stop_name', 'stop_lat', 'stop_lon', 'location_type', 'platform_code'], stops);
  add('routes.txt', ['route_id', 'agency_id', 'route_short_name', 'route_long_name', 'route_type', 'route_color', 'route_text_color'], routes);
  problems.push(...unnamed.values());
  add('trips.txt', ['route_id', 'service_id', 'trip_id', 'trip_headsign', 'direction_id', 'shape_id'], tripRows);
  add('stop_times.txt', ['trip_id', 'arrival_time', 'departure_time', 'stop_id', 'stop_sequence', 'shape_dist_traveled'], stopTimes);
  if (calendar.length > 0) {
    add('calendar.txt', ['service_id', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'start_date', 'end_date'], calendar);
  }
  if (calendarDates.length > 0) add('calendar_dates.txt', ['service_id', 'date', 'exception_type'], calendarDates);
  if (shapes.length > 0) add('shapes.txt', ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence', 'shape_dist_traveled'], shapes);
  if (fares.size > 0) {
    // Paid on the bus, one ride per fare.
    add('fare_attributes.txt', ['fare_id', 'price', 'currency_type', 'payment_method', 'transfers'],
      [...fares].sort((a, b) => a - b).map((yen) => [`fare-${String(yen)}`, yen, 'JPY', 0, 0]));
    add('fare_rules.txt', ['fare_id', 'route_id'], fareRules);
  }
  add('translations.txt', ['table_name', 'field_name', 'language', 'translation', 'record_id'], translations);
  const realtime: RealtimeIndex = { v: 1, routes: {}, patterns: {}, calendars: {}, trips: {} };
  for (const t of trips) {
    realtime.trips[t.id] = [feedId(t), t.routeId, t.patternId, t.calendarId];
    realtime.routes[t.routeId] ??= routeId.get(t.routeId) ?? '';
    realtime.patterns[t.patternId] ??= (patterns.get(t.patternId)?.stops ?? []).map((s) => [s.sequence, stopId.get(s.stopId) ?? '', s.stopId]);
  }
  for (const d of source.days) if (d.runs && used.calendars.has(d.calendarId)) (realtime.calendars[d.calendarId] ??= []).push(d.day);
  return { files, problems, withoutFares: fares.size === 0, routeIds: [...used.routes], realtime };
}
