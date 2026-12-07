/**
 * GTFS / GTFS-JP → Buspilot's schedule tables (internal concept/gtfs-design.md
 * §2, in the other direction).
 *
 * | GTFS                         | Buspilot                                         |
 * |------------------------------|--------------------------------------------------|
 * | routes.txt                   | route (gtfs_id = route_id, route_type, colours)  |
 * | stops.txt, location_type 0   | stop (gtfs_id = stop_id, name {ja, ja-Hrkt, en}) |
 * | shapes.txt                   | shape (source import)                            |
 * | calendar.txt                 | service_calendar (holidays come from the feed)   |
 * | calendar_dates.txt           | calendar_exception, consecutive dates merged     |
 * | trips.txt + stop_times.txt   | trip on a trip_pattern per distinct route,       |
 * |                              | direction, shape, stops and times (import_key)   |
 *
 * Lenient where a single record is wrong (decided 2026-12-02): it is repaired
 * (a bad colour is dropped, a name over the database's limit is cut) or
 * dropped (a trip whose times go backwards, a stop outside Japan and its
 * trips, an id over the limit), each with a finding (limits.ts, server#134). Whether the whole
 * feed may be imported is decided by policy.ts from the counts here.
 *
 * Not imported: fares, office_jp, transfers, pattern_jp, frequencies (none of
 * the measured feeds uses them).
 */
import { createHash } from 'node:crypto';
import type { CsvTable } from './csv.ts';
import { CsvError, eachCsvRow, parseCsv } from './csv.ts';
import type { FeedFiles } from './feed.ts';
import { charLength, cutText, limitLanguages, limits } from './limits.ts';
import { gtfsDate } from './period.ts';
import type { Texts } from './translations.ts';
import { Translations } from './translations.ts';

export interface ModelFinding {
  code: string;
  count: number;
  /** A few affected ids. */
  sample: string[];
}

/** A text cut to the database's limit: where it was and how long it was. */
export interface TextCut {
  file: string;
  /** The record's id (stop_id, route_id, trip_id, agency_id). */
  id: string;
  field: string;
  /** The language of a multilingual name; null for plain text. */
  lang: string | null;
  /** Characters (code points) before the cut. */
  length: number;
  max: number;
}

export interface RouteRow { gtfsId: string; name: Texts; shortName: string | null; color: string | null; textColor: string | null; routeType: number }
export interface StopRow { gtfsId: string; name: Texts; lat: number; lon: number; platformCode: string | null }
export interface ShapeRow { gtfsId: string; points: [number, number][] }
export interface CalendarRow { gtfsId: string; name: string; weekdays: number; startDate: string; endDate: string }
export interface ExceptionRow { calendarGtfsId: string; startDate: string; endDate: string; type: 'added' | 'removed' }
export interface PatternStopRow { stopSequence: number; stopGtfsId: string; arrival: number; departure: number }
export interface PatternRow { key: string; routeGtfsId: string; shapeGtfsId: string | null; direction: 0 | 1 | null; name: string; stops: PatternStopRow[] }
export interface TripRow { gtfsId: string; patternKey: string; calendarGtfsId: string; startTime: number; headsign: Texts | null }

export interface ImportModel {
  agencyName: Texts | null;
  routes: RouteRow[];
  stops: StopRow[];
  shapes: ShapeRow[];
  calendars: CalendarRow[];
  exceptions: ExceptionRow[];
  patterns: PatternRow[];
  trips: TripRow[];
  /** What was dropped or repaired, and why. */
  findings: ModelFinding[];
  /** Problems that make the feed unusable as a whole (policy.ts). */
  fatal: ModelFinding[];
  /**
   * Each text cut to its limit (also counted in findings as text-cut), of
   * the records that are written: stops, routes and calendars no trip uses
   * are left out, and so are their cuts.
   */
  cuts: TextCut[];
  counts: { tripsInFeed: number; stopsInFeed: number };
}

/** Japan with its remote islands, generously. */
const JAPAN = { minLat: 20, maxLat: 46, minLon: 122, maxLon: 154 };
const COLOR = /^[0-9A-Fa-f]{6}$/;
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;

class Findings {
  readonly map = new Map<string, ModelFinding>();
  add(code: string, id = ''): void {
    const f = this.map.get(code) ?? { code, count: 0, sample: [] };
    f.count++;
    if (id !== '' && f.sample.length < 5) f.sample.push(cutText(id, 100));
    this.map.set(code, f);
  }
  list(): ModelFinding[] { return [...this.map.values()]; }
}

/** "8:05:00" or "25:10:00" → seconds; null if not a time. */
export function parseTime(s: string): number | null {
  const m = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** Dates (YYYY-MM-DD) → ranges of consecutive days. */
export function toRanges(dates: string[]): { start: string; end: string }[] {
  const sorted = [...new Set(dates)].sort();
  const out: { start: string; end: string }[] = [];
  for (const d of sorted) {
    const last = out[out.length - 1];
    if (last && Date.parse(`${d}T00:00:00Z`) - Date.parse(`${last.end}T00:00:00Z`) === 86_400_000) last.end = d;
    else out.push({ start: d, end: d });
  }
  return out;
}

/**
 * Arrival and departure per stop with the gaps GTFS allows filled in: a
 * missing one of the two is copied from the other, and stops without any
 * time (not timepoints) get times interpolated by position between the
 * timed stops around them. The first and last stop need a time. Null when
 * a time can't be read or the ends are missing.
 */
export function fillTimes(raw: [number | null, number | null][]): { list: [number, number][]; interpolated: boolean } | null {
  if (raw.some(([a, d]) => Number.isNaN(a) || Number.isNaN(d))) return null;
  const known: ([number, number] | null)[] = raw.map(([a, d]) => (a === null && d === null ? null : [a ?? d ?? 0, d ?? a ?? 0]));
  if (known.length < 2 || !known[0] || !known[known.length - 1]) return null;
  let interpolated = false;
  const list: [number, number][] = [];
  for (let i = 0; i < known.length; i++) {
    const k = known[i];
    if (k) { list.push(k); continue; }
    interpolated = true;
    let j = i + 1;
    while (j < known.length && !known[j]) j++;
    const prev = list[i - 1];
    const next = known[j];
    if (!prev || !next) return null;
    const t = Math.round(prev[1] + ((next[0] - prev[1]) * 1) / (j - i + 1));
    list.push([t, t]);
  }
  return { list, interpolated };
}

export function patternKey(p: Omit<PatternRow, 'key' | 'name'>): string {
  const json = JSON.stringify([p.routeGtfsId, p.direction, p.shapeGtfsId, p.stops.map((s) => [s.stopSequence, s.stopGtfsId, s.arrival, s.departure])]);
  return createHash('sha256').update(json).digest('hex').slice(0, 32);
}

function nonEmpty(s: string | undefined): string | null {
  return s !== undefined && s !== '' ? s : null;
}

/** One stop time of a trip, as read: times in seconds, null when empty, NaN when unreadable. */
export interface StopTime { seq: number; stop: string; arr: number | null; dep: number | null }

const NO_TIME = -1;
const BAD_TIME = -2;

/**
 * stop_times.txt read row by row into typed arrays, a few bytes a row:
 * a big feed has over a million rows, and as row objects they need more
 * memory than the service has (server#218). `of` gives a trip's stop times
 * in file order.
 */
export function readStopTimes(text: string | undefined, findings: { add(code: string, id?: string): void }, fatal: { add(code: string, id?: string): void }): { of(tripId: string): StopTime[] } {
  const none = { of: (): StopTime[] => [] };
  if (text === undefined) {
    fatal.add('missing-file', 'stop_times.txt');
    return none;
  }
  // At most one row a line.
  let lines = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  const tripOf = new Int32Array(lines);
  const seqs = new Float64Array(lines);
  const stopOf = new Int32Array(lines);
  const arrs = new Int32Array(lines);
  const deps = new Int32Array(lines);
  const tripIndex = new Map<string, number>();
  const stopIndex = new Map<string, number>();
  const stopIds: string[] = [];
  let n = 0;
  // Empty: allowed (filled in later). Present but unreadable: dropped with its trip.
  const time = (v: string | undefined): number => (v === undefined || v === '' ? NO_TIME : (parseTime(v) ?? BAD_TIME));
  try {
    const t = eachCsvRow(text, {}, (r) => {
      const trip = r.trip_id ?? '';
      let ti = tripIndex.get(trip);
      if (ti === undefined) { ti = tripIndex.size; tripIndex.set(trip, ti); }
      const stop = r.stop_id ?? '';
      let si = stopIndex.get(stop);
      if (si === undefined) { si = stopIds.length; stopIndex.set(stop, si); stopIds.push(stop); }
      tripOf[n] = ti;
      seqs[n] = r.stop_sequence === undefined || r.stop_sequence === '' ? Number.NaN : Number(r.stop_sequence);
      stopOf[n] = si;
      arrs[n] = time(r.arrival_time);
      deps[n] = time(r.departure_time);
      n++;
    });
    for (const note of t.notes) findings.add(`csv-${note}`, 'stop_times.txt');
  } catch (err) {
    if (!(err instanceof CsvError)) throw err;
    fatal.add('unreadable-file', `stop_times.txt: ${err.message}`);
    return none;
  }
  // Rows grouped by trip, in file order within a trip (a counting sort).
  const start = new Int32Array(tripIndex.size + 1);
  for (let i = 0; i < n; i++) {
    const k = (tripOf[i] ?? 0) + 1;
    start[k] = (start[k] ?? 0) + 1;
  }
  for (let k = 0; k < tripIndex.size; k++) start[k + 1] = (start[k + 1] ?? 0) + (start[k] ?? 0);
  const order = new Int32Array(n);
  const fill = start.slice(0, tripIndex.size);
  for (let i = 0; i < n; i++) {
    const k = tripOf[i] ?? 0;
    order[fill[k] ?? 0] = i;
    fill[k] = (fill[k] ?? 0) + 1;
  }
  const value = (v: number): number | null => (v === NO_TIME ? null : v === BAD_TIME ? Number.NaN : v);
  return {
    of(tripId: string): StopTime[] {
      const k = tripIndex.get(tripId);
      if (k === undefined) return [];
      const out: StopTime[] = [];
      for (let j = start[k] ?? 0; j < (start[k + 1] ?? 0); j++) {
        const i = order[j] ?? 0;
        out.push({ seq: seqs[i] ?? Number.NaN, stop: stopIds[stopOf[i] ?? 0] ?? '', arr: value(arrs[i] ?? NO_TIME), dep: value(deps[i] ?? NO_TIME) });
      }
      return out;
    },
  };
}

export function buildModel(feed: FeedFiles): ImportModel {
  const findings = new Findings();
  const fatal = new Findings();
  // Cuts and dropped languages are reported at the end, only for records that are written.
  const allCuts: TextCut[] = [];
  const languageCuts: { file: string; id: string; field: string }[] = [];

  /** A plain text within `max` characters; a cut is recorded. */
  const fit = (file: string, field: string, id: string, s: string, max: number, lang: string | null = null): string => {
    const out = cutText(s, max);
    // The agency id is the only id not limited before: keep the report bounded.
    if (out !== s) allCuts.push({ file, id: cutText(id, limits.gtfsId), field, lang, length: charLength(s), max });
    return out;
  };
  /** A multilingual name within the name limit and at most 10 languages. */
  const fitTexts = (file: string, field: string, id: string, texts: Texts, max: number = limits.name): Texts => {
    const { texts: kept, dropped } = limitLanguages(texts);
    if (dropped.length) languageCuts.push({ file, id, field });
    const out: Texts = {};
    for (const [lang, v] of Object.entries(kept)) out[lang] = fit(file, field, id, v, max, lang);
    return out;
  };
  /**
   * True for an id the database can't store (over 255 characters): the
   * record is skipped, with one finding per id (not per row).
   */
  const longIds = new Set<string>();
  const skipLongId = (code: string, id: string): boolean => {
    if (charLength(id) <= limits.gtfsId) return false;
    if (!longIds.has(`${code}\u0000${id}`)) {
      longIds.add(`${code}\u0000${id}`);
      findings.add(code, id);
    }
    return true;
  };

  // skipBadRows: only where rows are independent of each other (server#162).
  const table = (name: string, required: boolean, skipBadRows = false): CsvTable | null => {
    const text = feed.text.get(name);
    if (text === undefined) {
      if (required) fatal.add('missing-file', name);
      return null;
    }
    try {
      const t = parseCsv(text, { skipBadRows });
      if (t.notes.length) for (const n of t.notes) findings.add(`csv-${n}`, name);
      for (const line of t.skippedLines) findings.add('csv-row-skipped', `${name}:${String(line)}`);
      return t;
    } catch (err) {
      if (!(err instanceof CsvError)) throw err;
      if (required) fatal.add('unreadable-file', `${name}: ${err.message}`);
      else findings.add('unreadable-file-ignored', `${name}: ${err.message}`);
      return null;
    }
  };

  const tr = new Translations(table('translations.txt', false, true));
  const agency = table('agency.txt', true);
  const stopsT = table('stops.txt', true);
  const routesT = table('routes.txt', true);
  const tripsT = table('trips.txt', true);
  const stopTimes = readStopTimes(feed.text.get('stop_times.txt'), findings, fatal);
  const calendarT = table('calendar.txt', false);
  const datesT = table('calendar_dates.txt', false);
  const shapesT = table('shapes.txt', false);
  if (!calendarT && !datesT) fatal.add('no-calendar');

  // Agency name (the operator's name when the feed has one agency).
  const agencies = agency?.rows ?? [];
  const firstAgency = agencies[0];
  const agencyName = agencies.length === 1 && firstAgency?.agency_name
    ? fitTexts('agency.txt', 'agency_name', firstAgency.agency_id ?? '', tr.i18n('agency', 'agency_name', firstAgency.agency_id ?? '', firstAgency.agency_name))
    : null;

  // Stops.
  const stops = new Map<string, StopRow>();
  let stopsInFeed = 0;
  for (const r of stopsT?.rows ?? []) {
    const lt = r.location_type ?? '';
    if (lt !== '' && lt !== '0') continue; // stations, entrances, nodes: not used by trips
    stopsInFeed++;
    const id = r.stop_id ?? '';
    const name = r.stop_name ?? '';
    if (id === '' || name === '') { findings.add('stop-without-id-or-name', id); continue; }
    if (skipLongId('stop-id-too-long', id)) continue;
    if (stops.has(id)) { findings.add('duplicate-stop-id', id); continue; }
    const lat = Number(r.stop_lat);
    const lon = Number(r.stop_lon);
    if (!(lat >= JAPAN.minLat && lat <= JAPAN.maxLat && lon >= JAPAN.minLon && lon <= JAPAN.maxLon)) {
      // Swapped coordinates included: no silent repair, the stop and its trips are dropped.
      findings.add('stop-outside-japan', id);
      continue;
    }
    const platformCode = nonEmpty(r.platform_code);
    stops.set(id, {
      gtfsId: id,
      name: fitTexts('stops.txt', 'stop_name', id, tr.i18n('stops', 'stop_name', id, name)),
      lat,
      lon,
      platformCode: platformCode === null ? null : fit('stops.txt', 'platform_code', id, platformCode, limits.platformCode),
    });
  }

  // Routes.
  const routes = new Map<string, RouteRow>();
  for (const r of routesT?.rows ?? []) {
    const id = r.route_id ?? '';
    const long = nonEmpty(r.route_long_name);
    const short = nonEmpty(r.route_short_name);
    if (id === '' || (!long && !short)) { findings.add('route-without-id-or-name', id); continue; }
    if (skipLongId('route-id-too-long', id)) continue;
    if (routes.has(id)) { findings.add('duplicate-route-id', id); continue; }
    let color = nonEmpty(r.route_color);
    let textColor = nonEmpty(r.route_text_color);
    if (color !== null && !COLOR.test(color)) { findings.add('bad-route-color-dropped', id); color = null; }
    if (textColor !== null && !COLOR.test(textColor)) { findings.add('bad-route-color-dropped', id); textColor = null; }
    if (textColor !== null && color === null) { findings.add('text-color-without-color-dropped', id); textColor = null; }
    const routeType = Number(r.route_type);
    const nameField = long ? 'route_long_name' : 'route_short_name';
    routes.set(id, {
      gtfsId: id,
      name: fitTexts('routes.txt', nameField, id, tr.i18n('routes', nameField, id, long ?? short ?? id)),
      shortName: short === null ? null : fit('routes.txt', 'route_short_name', id, short, limits.routeShortName),
      color: color?.toUpperCase() ?? null,
      textColor: textColor?.toUpperCase() ?? null,
      routeType: Number.isInteger(routeType) && routeType >= 0 && routeType <= 1702 ? routeType : 3,
    });
  }

  // Shapes.
  const points = new Map<string, { seq: number; lat: number; lon: number }[]>();
  for (const r of shapesT?.rows ?? []) {
    const id = r.shape_id ?? '';
    const lat = Number(r.shape_pt_lat);
    const lon = Number(r.shape_pt_lon);
    const seq = Number(r.shape_pt_sequence);
    if (id === '' || !Number.isFinite(seq) || !(lat >= JAPAN.minLat && lat <= JAPAN.maxLat && lon >= JAPAN.minLon && lon <= JAPAN.maxLon)) {
      findings.add('bad-shape-point', id);
      continue;
    }
    if (skipLongId('shape-id-too-long', id)) continue;
    const list = points.get(id) ?? [];
    list.push({ seq, lat, lon });
    points.set(id, list);
  }
  const shapes = new Map<string, ShapeRow>();
  for (const [id, list] of points) {
    list.sort((a, b) => a.seq - b.seq);
    const pts: [number, number][] = [];
    for (const p of list) {
      const last = pts[pts.length - 1];
      if (!last || last[0] !== p.lon || last[1] !== p.lat) pts.push([p.lon, p.lat]);
    }
    if (pts.length < 2) { findings.add('shape-too-short-dropped', id); continue; }
    shapes.set(id, { gtfsId: id, points: pts });
  }

  // Calendars.
  const calendars = new Map<string, CalendarRow>();
  for (const r of calendarT?.rows ?? []) {
    const id = r.service_id ?? '';
    const start = gtfsDate(r.start_date);
    const end = gtfsDate(r.end_date);
    if (id === '' || !start || !end || end < start) { findings.add('bad-calendar', id); continue; }
    if (skipLongId('calendar-id-too-long', id)) continue;
    if (calendars.has(id)) { findings.add('duplicate-calendar', id); continue; }
    let weekdays = 0;
    WEEKDAYS.forEach((d, i) => { if (r[d] === '1') weekdays |= 1 << i; });
    calendars.set(id, { gtfsId: id, name: fit('calendar.txt', 'service_id', id, id, limits.calendarName), weekdays, startDate: start, endDate: end });
  }
  const dates = new Map<string, { added: string[]; removed: string[] }>();
  for (const r of datesT?.rows ?? []) {
    const id = r.service_id ?? '';
    const d = gtfsDate(r.date);
    const type = r.exception_type === '1' ? 'added' : r.exception_type === '2' ? 'removed' : null;
    if (id === '' || !d || !type) { findings.add('bad-calendar-date', id); continue; }
    if (skipLongId('calendar-id-too-long', id)) continue;
    const e = dates.get(id) ?? { added: [], removed: [] };
    e[type].push(d);
    dates.set(id, e);
  }
  const exceptions: ExceptionRow[] = [];
  for (const [id, e] of dates) {
    if (!calendars.has(id)) {
      // A service only in calendar_dates: no weekdays, runs on its added dates.
      const all = [...e.added].sort();
      const first = all[0];
      const last = all[all.length - 1];
      if (!first || !last) continue;
      calendars.set(id, { gtfsId: id, name: fit('calendar_dates.txt', 'service_id', id, id, limits.calendarName), weekdays: 0, startDate: first, endDate: last });
    }
    // A date both added and removed: added wins, as in private.calendar_runs_on.
    for (const r of toRanges(e.added)) exceptions.push({ calendarGtfsId: id, startDate: r.start, endDate: r.end, type: 'added' });
    const added = new Set(e.added);
    for (const r of toRanges(e.removed.filter((d) => !added.has(d)))) exceptions.push({ calendarGtfsId: id, startDate: r.start, endDate: r.end, type: 'removed' });
  }

  // Trips and patterns.
  const patterns = new Map<string, PatternRow>();
  const trips: TripRow[] = [];
  const seenTrips = new Set<string>();
  const usedStops = new Set<string>();
  const usedRoutes = new Set<string>();
  const usedShapes = new Set<string>();
  const usedCalendars = new Set<string>();
  let tripsInFeed = 0;
  for (const t of tripsT?.rows ?? []) {
    tripsInFeed++;
    const id = t.trip_id ?? '';
    if (id === '' || seenTrips.has(id)) { findings.add('duplicate-or-empty-trip-id', id); continue; }
    seenTrips.add(id);
    if (skipLongId('trip-id-too-long', id)) continue;
    const routeId = t.route_id ?? '';
    const serviceId = t.service_id ?? '';
    if (!routes.has(routeId)) { findings.add('trip-unknown-route', id); continue; }
    if (!calendars.has(serviceId)) { findings.add('trip-unknown-service', id); continue; }
    const st = stopTimes.of(id).sort((a, b) => a.seq - b.seq);
    if (st.length < 2) { findings.add('trip-without-stop-times', id); continue; }
    if (st.length > limits.patternStops) { findings.add('trip-too-many-stops', id); continue; }
    if (st.some((s) => !Number.isInteger(s.seq) || s.seq < 0) || new Set(st.map((s) => s.seq)).size !== st.length) {
      findings.add('trip-bad-stop-sequence', id);
      continue;
    }
    if (st.some((s) => !stops.has(s.stop))) { findings.add('trip-unknown-or-dropped-stop', id); continue; }
    const times = fillTimes(st.map((s) => [s.arr, s.dep]));
    if (!times) { findings.add('trip-without-times', id); continue; }
    if (times.interpolated) findings.add('times-interpolated', id);
    // The trip starts at its first arrival, so no offset is negative when a
    // bus waits at its first stop.
    const start = times.list[0]?.[0] ?? 0;
    if (start >= 172_800) { findings.add('trip-starts-after-48h', id); continue; }
    let prev = start;
    let backwards = false;
    const ps: PatternStopRow[] = [];
    for (let i = 0; i < st.length; i++) {
      const s = st[i];
      const time = times.list[i];
      if (!s || !time) continue;
      const [a, d] = time;
      if (a < prev || d < a) backwards = true;
      prev = d;
      ps.push({ stopSequence: s.seq, stopGtfsId: s.stop, arrival: a - start, departure: d - start });
    }
    if (backwards) { findings.add('trip-times-backwards', id); continue; }
    let shapeId = nonEmpty(t.shape_id);
    if (shapeId !== null && !shapes.has(shapeId)) { findings.add('trip-unknown-shape-ignored', id); shapeId = null; }
    const dir = t.direction_id === '0' ? 0 : t.direction_id === '1' ? 1 : null;
    const base = { routeGtfsId: routeId, shapeGtfsId: shapeId, direction: dir, stops: ps } as const;
    const key = patternKey(base);
    if (!patterns.has(key)) {
      const first = stops.get(st[0]?.stop ?? '')?.name.ja ?? '';
      const last = stops.get(st[st.length - 1]?.stop ?? '')?.name.ja ?? '';
      // Built from names already cut: not a text of the feed, so no cut is recorded.
      patterns.set(key, { ...base, key, name: cutText(`${first} → ${last}`, limits.patternName) });
    }
    const headsign = nonEmpty(t.trip_headsign);
    trips.push({
      gtfsId: id,
      patternKey: key,
      calendarGtfsId: serviceId,
      startTime: start,
      headsign: headsign ? fitTexts('trips.txt', 'trip_headsign', id, tr.i18n('trips', 'trip_headsign', id, headsign)) : null,
    });
    for (const s of st) usedStops.add(s.stop);
    usedRoutes.add(routeId);
    usedCalendars.add(serviceId);
    if (shapeId) usedShapes.add(shapeId);
  }
  if (trips.length === 0) fatal.add('no-trips');

  // Only what is written: a stop, route or calendar no trip uses is left out below.
  const written = (file: string, id: string): boolean =>
    file === 'stops.txt' ? usedStops.has(id)
      : file === 'routes.txt' ? usedRoutes.has(id)
        : file === 'calendar.txt' || file === 'calendar_dates.txt' ? usedCalendars.has(id)
          : true;
  const cuts = allCuts.filter((c) => written(c.file, c.id));
  for (const c of cuts) findings.add('text-cut', `${c.file}:${c.field}:${c.id}`);
  for (const c of languageCuts) if (written(c.file, c.id)) findings.add('languages-cut', `${c.file}:${c.field}:${c.id}`);

  return {
    agencyName,
    // Only what the imported trips use (a stop or route without trips would be a dead end for riders).
    routes: [...routes.values()].filter((r) => usedRoutes.has(r.gtfsId)),
    stops: [...stops.values()].filter((s) => usedStops.has(s.gtfsId)),
    shapes: [...shapes.values()].filter((s) => usedShapes.has(s.gtfsId)),
    calendars: [...calendars.values()].filter((c) => usedCalendars.has(c.gtfsId)),
    exceptions: exceptions.filter((e) => usedCalendars.has(e.calendarGtfsId)),
    patterns: [...patterns.values()],
    trips,
    findings: findings.list(),
    fatal: fatal.list(),
    cuts,
    counts: { tripsInFeed, stopsInFeed },
  };
}
