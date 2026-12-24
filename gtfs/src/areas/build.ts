/**
 * Builds the area files and their catalogue (server#95, format in
 * docs/area-files.md) from imported operators' rows (rows.ts). Moved here
 * from the engine (server#173): the gtfs service builds the files with each
 * timetable build and the engine serves them. Pure: the same rows
 * give byte-identical files, so an area's version (a hash of its file)
 * changes only when its data does.
 *
 * The caller gives rows of open feeds or of restricted ones, never both: they
 * become separate files at separate addresses (server#217).
 *
 * Only what every rider may see: operators whose feed has an attribution (not excluded,
 * not gone, an active version) and a prefecture, their active public routes
 * with at least one trip, and the patterns, stops, calendars and trips of
 * those routes.
 */
import { createHash } from 'node:crypto';
import type { FeedAccess } from '../config.ts';
import type { AreaOperatorRows, AreaPatternStop, Attribution, I18nText } from './rows.ts';
import { stableRef } from './rows.ts';
import { prefectureAreaId, prefectureName } from './prefectures.ts';

export const AREA_FORMAT = 1;

/**
 * Revision of this build code, part of the timetable build id (timetables.ts):
 * raise it when a change here or in rows.ts changes the files, so the next
 * run builds them again although no feed changed. Not the format (`v`).
 */
export const AREA_BUILD = 3;

export const PROCESSED_BY: I18nText = { ja: 'Buspilot が加工して作成', en: 'Processed by Buspilot' };

type Text = Record<string, string>;
type DateRange = [string, string];

interface FileOperator {
  id: string;
  /** Stable key of the feed (server#171); absent until set. Routes, stops and trips carry `ref`, `<feedKey>:<GTFS id>`. */
  feedKey?: string;
  slug: string;
  name: Text;
  timeZone: string;
  source: 'import';
  realtime: boolean;
  publisherHasRealtime: boolean;
  /** The fare of every ride in yen when the feed has exactly one price (server#111), 0 when free; null: unknown or it varies. */
  fare: number | null;
  /** With its own provider (server#161): an area can mix gtfs-data.jp and ODPT feeds. */
  attribution: Attribution;
}

interface FileRoute {
  id: string; ref?: string; op: number; gtfsId?: string; name: Text; shortName?: string; color?: string; textColor?: string; type: number;
}
interface FileStop {
  id: string; ref?: string; op: number; gtfsId?: string; name: Text; lon: number; lat: number; platform?: string; group: number;
}
interface FilePattern {
  route: number; direction?: number; stops: number[]; times: number[];
  /** Positions in `stops` where riders can't board / alight, and each position's own headsign (server#114). */
  noPickup?: number[]; noDropOff?: number[]; headsigns?: (Text | null)[];
}
interface FileCalendar { op: number; weekdays: number; start: string; end: string; added?: DateRange[]; removed?: DateRange[] }
interface FileTrip { id: string; ref?: string; gtfsId?: string; pattern: number; calendar: number; start: number; headsign?: Text }

export interface AreaFileBody {
  v: number;
  area: { id: string; name: Text };
  /** One operator's provider, for apps that read only this; each operator's attribution has its own (server#161). */
  provider: Attribution['provider'];
  processedBy: Text;
  operators: FileOperator[];
  routes: FileRoute[];
  stops: FileStop[];
  patterns: FilePattern[];
  calendars: FileCalendar[];
  trips: FileTrip[];
}

export interface CatalogueArea {
  id: string;
  name: Text;
  bbox: [number, number, number, number];
  version: string;
  url: string;
  bytes: number;
  validFrom: string | null;
  validTo: string | null;
  counts: { operators: number; routes: number; stops: number; trips: number };
  /** `feedKey`: which area has a followed stop or an opened link, before the area file is there (server#357). */
  operators: { id: string; feedKey?: string; name: Text; realtime: boolean; attribution: FileOperator['attribution'] }[];
}

/** One built area: its file (uncompressed JSON) and what the catalogue says about it, except the download size. */
export interface BuiltArea {
  id: string;
  version: string;
  json: string;
  entry: Omit<CatalogueArea, 'bytes'>;
}

const NAME_LANGS = ['ja', 'ja-Hrkt', 'en'] as const;
const SHORT_LANGS = ['ja', 'en'] as const;

/** The languages the file carries, in a fixed order; null when none is there. */
function pick(text: I18nText | null | undefined, langs: readonly string[]): Text | null {
  if (!text) return null;
  const out: Text = {};
  for (const l of langs) {
    const v = (text)[l];
    if (typeof v === 'string' && v !== '') out[l] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Like pick, but always with `ja`: a name without Japanese gets the English
 * one, else the reading, else any, else `fallback` there (the spec promises
 * `ja` on every name).
 */
function nameOf(text: I18nText, langs: readonly string[], fallback = ''): Text {
  const picked = pick(text, langs) ?? {};
  if (picked.ja) return picked;
  const any = Object.values(text).find((v) => typeof v === 'string' && v !== '');
  return { ja: picked.en ?? picked['ja-Hrkt'] ?? any ?? fallback, ...picked };
}

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Compares strings by code unit (stable across locales, unlike localeCompare). */
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const versionOf = (json: string): string => createHash('sha256').update(json).digest('hex').slice(0, 16);

/** Where the engine serves each kind of area file: the open ones to anyone, the restricted ones only signed in (server#217). */
const AREA_PATHS: Record<FeedAccess, string> = { open: '/v1/public/areas', restricted: '/v1/member/areas' };

export const areaFileUrl = (id: string, version: string, access: FeedAccess): string => `${AREA_PATHS[access]}/${id}/${version}.json`;

/** What one operator contributes once filtered to public routes with trips; null when nothing is left. */
function shownRows(rows: AreaOperatorRows) {
  const routes = new Map(rows.routes.filter((r) => r.shown).map((r) => [r.id, r]));
  // A calendar that skips national holidays would need them expanded into
  // `removed` dates first; imported GTFS-JP calendars never do (they list
  // holidays themselves), so such a calendar's trips are left out rather
  // than shipped with wrong service days.
  const calendars = new Map(rows.calendars.filter((c) => !c.skipNationalHolidays).map((c) => [c.id, c]));
  const patterns = new Map(rows.patterns.filter((p) => !p.archived && routes.has(p.routeId)).map((p) => [p.id, p]));
  const stopsOf = new Map<string, AreaPatternStop[]>();
  for (const ps of rows.patternStops) {
    if (!patterns.has(ps.patternId)) continue;
    let list = stopsOf.get(ps.patternId);
    if (!list) stopsOf.set(ps.patternId, list = []);
    list.push(ps);
  }
  const stops = new Map(rows.stops.map((s) => [s.id, s]));
  // A pattern needs two stops, all of them known.
  for (const [id, list] of stopsOf) {
    list.sort((a, b) => a.sequence - b.sequence);
    if (list.length < 2 || list.some((ps) => !stops.has(ps.stopId))) stopsOf.delete(id);
  }
  const trips = rows.trips.filter((t) => stopsOf.has(t.patternId) && calendars.has(t.calendarId));
  if (trips.length === 0) return null;
  const usedPatterns = new Set(trips.map((t) => t.patternId));
  const usedRoutes = new Set([...usedPatterns].map((p) => patterns.get(p)?.routeId));
  const usedStops = new Set<string>();
  for (const p of usedPatterns) for (const ps of stopsOf.get(p) ?? []) usedStops.add(ps.stopId);
  const usedCalendars = new Set(trips.map((t) => t.calendarId));
  return {
    routes: [...routes.values()].filter((r) => usedRoutes.has(r.id)),
    patterns: [...patterns.values()].filter((p) => usedPatterns.has(p.id)),
    stopsOf,
    stops: rows.stops.filter((s) => usedStops.has(s.id)),
    calendars: rows.calendars.filter((c) => usedCalendars.has(c.id)),
    exceptions: rows.exceptions.filter((x) => usedCalendars.has(x.calendarId)),
    trips,
  };
}

/** Builds one area from its operators' rows (each with an operator, an attribution and something to show). */
function buildArea(prefId: number, members: { rows: AreaOperatorRows; shown: NonNullable<ReturnType<typeof shownRows>> }[], access: FeedAccess): BuiltArea {
  const id = prefectureAreaId(prefId) ?? '';
  const name = prefectureName(prefId);
  members.sort((a, b) => cmp(a.rows.operator?.slug ?? '', b.rows.operator?.slug ?? ''));
  const body: AreaFileBody = {
    v: AREA_FORMAT, area: { id, name }, provider: { name: {}, url: '', licenceId: '' }, processedBy: PROCESSED_BY,
    operators: [], routes: [], stops: [], patterns: [], calendars: [], trips: [],
  };
  const provider = members.find((m) => m.rows.operator?.attribution)?.rows.operator?.attribution?.provider ?? null;
  const routeIndex = new Map<string, number>();
  const stopIndex = new Map<string, number>();
  const patternIndex = new Map<string, number>();
  const calendarIndex = new Map<string, number>();
  const groups = new Map<string, number>();
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  let validFrom: string | null = null, validTo: string | null = null;

  for (const { rows, shown } of members) {
    const o = rows.operator;
    const a = o?.attribution;
    if (!o || !a) continue;
    const op = body.operators.length;
    const attribution: FileOperator['attribution'] = {
      publisherName: a.publisherName, publisherUrl: a.publisherUrl, feedName: a.feedName, feedPageUrl: a.feedPageUrl,
      licenceId: a.licenceId, licenceUrl: a.licenceUrl, asOf: a.asOf, timetableStartsOn: a.timetableStartsOn, timetableEndsOn: a.timetableEndsOn,
      obtainedAt: a.obtainedAt, provider: a.provider,
    };
    const operator: FileOperator = {
      id: o.id, slug: o.slug, name: nameOf(o.name, SHORT_LANGS), timeZone: o.timezone, source: 'import',
      // Live status for imported feeds comes with server#47.
      realtime: false, publisherHasRealtime: o.publisherHasRealtime, fare: o.flatFare, attribution,
    };
    if (o.feedKey) operator.feedKey = o.feedKey;
    body.operators.push(sortKeys(operator, ['id', 'feedKey', 'slug', 'name', 'timeZone', 'source', 'realtime', 'publisherHasRealtime', 'fare', 'attribution']));
    if (a.timetableStartsOn && (validFrom === null || a.timetableStartsOn < validFrom)) validFrom = a.timetableStartsOn;
    if (a.timetableEndsOn && (validTo === null || a.timetableEndsOn > validTo)) validTo = a.timetableEndsOn;

    const routes = [...shown.routes].sort((x, y) => x.sortOrder - y.sortOrder || cmp(x.gtfsId ?? '', y.gtfsId ?? '') || cmp(x.id, y.id));
    for (const r of routes) {
      routeIndex.set(r.id, body.routes.length);
      const route: FileRoute = { id: r.id, op, name: nameOf(r.name, SHORT_LANGS), type: r.type };
      if (r.gtfsId) route.gtfsId = r.gtfsId;
      const routeRef = stableRef(o.feedKey, r.gtfsId);
      if (routeRef) route.ref = routeRef;
      if (r.shortName) route.shortName = r.shortName;
      if (r.color && r.textColor) { route.color = r.color.toUpperCase(); route.textColor = r.textColor.toUpperCase(); }
      body.routes.push(sortKeys(route, ['id', 'ref', 'op', 'gtfsId', 'name', 'shortName', 'color', 'textColor', 'type']));
    }

    const stops = [...shown.stops].sort((x, y) => cmp(x.gtfsId ?? '', y.gtfsId ?? '') || cmp(x.id, y.id));
    for (const s of stops) {
      stopIndex.set(s.id, body.stops.length);
      const stopName = nameOf(s.name, NAME_LANGS, s.gtfsId ?? '');
      // Poles of one stop share the operator and the Japanese name; a stop without one is its own group.
      const ja = (s.name).ja;
      const key = ja ? `${op}\u0000${ja}` : `\u0001${s.id}`;
      let group = groups.get(key);
      if (group === undefined) groups.set(key, group = groups.size);
      const lon = round6(s.lon), lat = round6(s.lat);
      const stop: FileStop = { id: s.id, op, name: stopName, lon, lat, group };
      if (s.gtfsId) stop.gtfsId = s.gtfsId;
      const stopRef = stableRef(o.feedKey, s.gtfsId);
      if (stopRef) stop.ref = stopRef;
      if (s.platform) stop.platform = s.platform;
      body.stops.push(sortKeys(stop, ['id', 'ref', 'op', 'gtfsId', 'name', 'lon', 'lat', 'platform', 'group']));
      west = Math.min(west, lon); east = Math.max(east, lon); south = Math.min(south, lat); north = Math.max(north, lat);
    }

    const patterns = [...shown.patterns].sort((x, y) => (routeIndex.get(x.routeId) ?? 0) - (routeIndex.get(y.routeId) ?? 0) || cmp(x.id, y.id));
    for (const p of patterns) {
      patternIndex.set(p.id, body.patterns.length);
      const list = shown.stopsOf.get(p.id) ?? [];
      const pattern: FilePattern = {
        route: routeIndex.get(p.routeId) ?? -1,
        stops: list.map((ps) => stopIndex.get(ps.stopId) ?? -1),
        times: list.flatMap((ps) => [ps.arrivalS, ps.departureS]),
      };
      if (p.direction !== null) pattern.direction = p.direction;
      const noPickup = list.flatMap((ps, i) => (ps.noPickup ? [i] : []));
      const noDropOff = list.flatMap((ps, i) => (ps.noDropOff ? [i] : []));
      const headsigns = list.map((ps) => pick(ps.headsign, SHORT_LANGS));
      if (noPickup.length > 0) pattern.noPickup = noPickup;
      if (noDropOff.length > 0) pattern.noDropOff = noDropOff;
      if (headsigns.some((h) => h !== null)) pattern.headsigns = headsigns;
      body.patterns.push(sortKeys(pattern, ['route', 'direction', 'stops', 'times', 'noPickup', 'noDropOff', 'headsigns']));
    }

    const ranges = (calendarId: string, type: 'added' | 'removed'): DateRange[] => shown.exceptions
      .filter((x) => x.calendarId === calendarId && x.type === type)
      .map((x): DateRange => [x.start, x.end])
      .sort((x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]));
    const calendars = [...shown.calendars].sort((x, y) => cmp(x.gtfsId ?? '', y.gtfsId ?? '') || cmp(x.id, y.id));
    for (const c of calendars) {
      // Imported GTFS-JP calendars list holidays themselves (skip_national_holidays is false for
      // them); Office calendars that skip holidays would need them expanded here first.
      calendarIndex.set(c.id, body.calendars.length);
      const calendar: FileCalendar = { op, weekdays: c.weekdays, start: c.start, end: c.end };
      const added = ranges(c.id, 'added');
      const removed = ranges(c.id, 'removed');
      if (added.length > 0) calendar.added = added;
      if (removed.length > 0) calendar.removed = removed;
      body.calendars.push(calendar);
    }

    const trips = [...shown.trips].sort((x, y) => (patternIndex.get(x.patternId) ?? 0) - (patternIndex.get(y.patternId) ?? 0)
      || x.startS - y.startS || cmp(x.gtfsId ?? '', y.gtfsId ?? '') || cmp(x.id, y.id));
    for (const t of trips) {
      const trip: FileTrip = { id: t.id, pattern: patternIndex.get(t.patternId) ?? -1, calendar: calendarIndex.get(t.calendarId) ?? -1, start: t.startS };
      if (t.gtfsId) trip.gtfsId = t.gtfsId;
      const tripRef = stableRef(o.feedKey, t.gtfsId);
      if (tripRef) trip.ref = tripRef;
      const headsign = pick(t.headsign, SHORT_LANGS);
      if (headsign) trip.headsign = headsign;
      body.trips.push(sortKeys(trip, ['id', 'ref', 'gtfsId', 'pattern', 'calendar', 'start', 'headsign']));
    }
  }

  if (provider) body.provider = provider;
  const json = JSON.stringify(body);
  const version = versionOf(json);
  return {
    id, version, json,
    entry: {
      id, name,
      bbox: [west, south, east, north],
      version, url: areaFileUrl(id, version, access),
      validFrom, validTo,
      counts: { operators: body.operators.length, routes: body.routes.length, stops: body.stops.length, trips: body.trips.length },
      operators: body.operators.map((o) => ({ id: o.id, ...(o.feedKey ? { feedKey: o.feedKey } : {}), name: o.name, realtime: o.realtime, attribution: o.attribution })),
    },
  };
}

/** Puts an object's keys in a fixed order (so JSON.stringify is stable whatever order they were set in). */
function sortKeys<T extends object>(o: T, order: readonly string[]): T {
  const out: Record<string, unknown> = {};
  for (const k of order) if (k in o) out[k] = (o as Record<string, unknown>)[k];
  return out as T;
}

export interface BuildResult {
  areas: BuiltArea[];
  /** The repository credit (from any attribution); null when no area was built. */
  provider: Attribution['provider'] | null;
  /** Operators left out: no attribution (excluded, gone, no active version), no prefecture, or nothing public with trips. */
  skipped: { operatorId: string; reason: 'no attribution' | 'no prefecture' | 'nothing to show' }[];
}

/** Builds every area from imported operators' rows, all of feeds with this access. */
export function buildAreas(rows: Iterable<AreaOperatorRows>, access: FeedAccess): BuildResult {
  const byPref = new Map<number, { rows: AreaOperatorRows; shown: NonNullable<ReturnType<typeof shownRows>> }[]>();
  const skipped: BuildResult['skipped'] = [];
  let provider: Attribution['provider'] | null = null;
  for (const r of rows) {
    const o = r.operator;
    if (!o) continue;
    if (!o.attribution) { skipped.push({ operatorId: o.id, reason: 'no attribution' }); continue; }
    if (o.prefId === null || prefectureAreaId(o.prefId) === null) { skipped.push({ operatorId: o.id, reason: 'no prefecture' }); continue; }
    const shown = shownRows(r);
    if (!shown) { skipped.push({ operatorId: o.id, reason: 'nothing to show' }); continue; }
    provider ??= o.attribution.provider;
    let list = byPref.get(o.prefId);
    if (!list) byPref.set(o.prefId, list = []);
    list.push({ rows: r, shown });
  }
  const areas = [...byPref].sort((a, b) => a[0] - b[0]).map(([pref, members]) => buildArea(pref, members, access));
  return { areas, provider, skipped };
}

/** The catalogue JSON for these areas (each with its gzipped size). */
export function catalogueJson(areas: readonly (BuiltArea & { bytes: number })[], provider: Attribution['provider'] | null): string {
  return JSON.stringify({
    v: AREA_FORMAT,
    areas: areas.map((a) => ({ ...a.entry, bytes: a.bytes })).map((a) => sortKeys(a, ['id', 'name', 'bbox', 'version', 'url', 'bytes', 'validFrom', 'validTo', 'counts', 'operators'])),
    provider,
    processedBy: PROCESSED_BY,
  });
}
