/**
 * Builds the area files of listed Office operators (server#113) in the
 * format of the imported ones (docs/area-files.md, `v: 1`;
 * gtfs/src/areas/build.ts). Pure: the same rows give the same bytes, so an
 * area's version changes only when its data does.
 */
import { createHash } from 'node:crypto';
import type { I18nText } from '../alerts/types.ts';
import type { ListedCalendar, ListedOperator, ListedPattern, ListedRoute } from '../store/listed.ts';
import { areaOf, prefectureName } from './prefectures.ts';

export const LISTED_PATH = '/v1/public/listed-areas';

type Text = Record<string, string>;
type DateRange = [string, string];

export interface BuiltArea {
  id: string;
  /** First 16 hex characters of the sha256 of `json`. */
  version: string;
  json: string;
  /** What the catalogue says about it, except the download size. */
  entry: object;
}

const STOP_LANGS = ['ja', 'ja-Hrkt', 'en'];
const LANGS = ['ja', 'en'];

/** Compares strings by code unit (the same everywhere, unlike localeCompare). */
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

/** The languages the file carries, tags as they are written officially (staff data may have ja-hrkt); null when there is none. */
function pick(text: I18nText | null, langs: readonly string[]): Text | null {
  const out: Text = {};
  for (const lang of langs) {
    const v = Object.entries(text ?? {}).find(([k, x]) => k.toLowerCase() === lang.toLowerCase() && typeof x === 'string' && x.trim() !== '')?.[1];
    if (v !== undefined) out[lang] = v.trim();
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Like pick, but always with `ja`, as the format promises. */
function nameOf(text: I18nText, langs: readonly string[]): Text {
  const picked = pick(text, langs) ?? {};
  if (picked.ja !== undefined) return picked;
  return { ja: picked.en ?? picked['ja-Hrkt'] ?? Object.values(text).find((v) => v !== '') ?? '', ...picked };
}

/** Black or white, whichever reads better on the colour (WCAG luminance; as in the published GTFS file). */
export function textColorOn(color: string): string {
  const [r = 0, g = 0, b = 0] = [0, 2, 4].map((i) => {
    const c = parseInt(color.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (l + 0.05) >= (l + 0.05) / 0.05 ? 'FFFFFF' : '000000';
}

/** Yen when every ride costs the same, 0 when free; null when it varies or a route has no fare entered. */
function flatFare(routes: readonly ListedRoute[]): number | null {
  const fares = new Set(routes.map((r) => (r.fareKind === 'free' ? 0 : r.fareKind === 'flat' ? r.fareYen : null)));
  const [fare = null] = fares;
  return fares.size === 1 ? fare : null;
}

/**
 * Added and removed dates. National holidays the calendar skips are removed
 * ones: `added` wins over them for the app, as in private.calendar_runs_on.
 * Those it runs on (土日祝) are added ones, except where the operator removed
 * the day: that wins over a holiday, but not over `added` in the app.
 */
function datesOf(c: ListedCalendar): { added: DateRange[]; removed: DateRange[] } {
  const ranges = (type: 'added' | 'removed'): DateRange[] => c.exceptions.filter((e) => e.type === type).map((e) => [e.start, e.end]);
  const added = ranges('added'), removed = ranges('removed');
  const covers = (list: DateRange[], day: string): boolean => list.some(([from, to]) => from <= day && day <= to);
  for (const day of c.holidays) {
    if (covers(removed, day)) continue;
    if (!c.runsOnHolidays) removed.push([day, day]);
    else if (!covers(added, day)) added.push([day, day]);
  }
  const sorted = (list: DateRange[]): DateRange[] => list.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  return { added: sorted(added), removed: sorted(removed) };
}

/** Two stops or more, times that never go back: what a rider can use (as the import keeps them). */
function usable(p: ListedPattern): boolean {
  let before = 0;
  for (const s of p.stops) {
    if (s.arrivalS < before || s.departureS < s.arrivalS) return false;
    before = s.departureS;
  }
  return p.stops.length >= 2;
}

/** The operator with only what a file can show; null when nothing is left. */
function shown(o: ListedOperator): ListedOperator | null {
  const patterns = o.patterns.filter(usable);
  const patternIds = new Set(patterns.map((p) => p.id));
  const trips = o.trips.filter((t) => patternIds.has(t.patternId));
  if (trips.length === 0) return null;
  const routeIds = new Set(patterns.map((p) => p.routeId));
  const stopIds = new Set(patterns.flatMap((p) => p.stops.map((s) => s.stopId)));
  const calendarIds = new Set(trips.map((t) => t.calendarId));
  return {
    ...o, patterns, trips,
    routes: o.routes.filter((r) => routeIds.has(r.id)),
    stops: o.stops.filter((s) => stopIds.has(s.id)),
    calendars: o.calendars.filter((c) => calendarIds.has(c.id)),
  };
}

function buildArea(id: string, operators: readonly ListedOperator[]): BuiltArea {
  const name = prefectureName(id);
  const body = {
    v: 1, area: { id, name }, provider: null,
    operators: [] as object[], routes: [] as object[], stops: [] as object[], patterns: [] as object[], calendars: [] as object[], trips: [] as object[],
  };
  const routeAt = new Map<string, number>(), stopAt = new Map<string, number>(), patternAt = new Map<string, number>(), calendarAt = new Map<string, number>();
  const at = (map: Map<string, number>, key: string): number => {
    const i = map.get(key);
    if (i === undefined) throw new Error('listed rows are not consistent');
    return i;
  };
  const groups = new Map<string, number>();
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  const listed: object[] = [];
  for (const o of [...operators].sort((a, b) => cmp(a.slug, b.slug))) {
    const op = body.operators.length;
    const opName = nameOf(o.name, LANGS);
    body.operators.push({
      id: o.id, slug: o.slug, name: opName, timeZone: o.timezone, source: 'office', realtime: true, publisherHasRealtime: false, fare: flatFare(o.routes),
    });
    listed.push({ id: o.id, name: opName, source: 'office', realtime: true });

    for (const r of [...o.routes].sort((a, b) => a.sortOrder - b.sortOrder || cmp(a.id, b.id))) {
      routeAt.set(r.id, body.routes.length);
      body.routes.push({
        id: r.id, op, name: nameOf(r.name, LANGS),
        ...(r.shortName ? { shortName: r.shortName } : {}),
        ...(r.color ? { color: r.color.toUpperCase(), textColor: (r.textColor ?? textColorOn(r.color)).toUpperCase() } : {}),
        type: r.type,
      });
    }
    for (const s of [...o.stops].sort((a, b) => cmp(a.id, b.id))) {
      stopAt.set(s.id, body.stops.length);
      const stopName = nameOf(s.name, STOP_LANGS);
      // Poles of one stop share the operator and the Japanese name.
      const key = pick(s.name, ['ja']) ? `${String(op)}\u0000${stopName.ja ?? ''}` : `\u0001${s.id}`;
      let group = groups.get(key);
      if (group === undefined) groups.set(key, group = groups.size);
      const lon = round6(s.lon), lat = round6(s.lat);
      body.stops.push({ id: s.id, op, name: stopName, lon, lat, ...(s.platform ? { platform: s.platform } : {}), group });
      bbox[0] = Math.min(bbox[0], lon); bbox[1] = Math.min(bbox[1], lat); bbox[2] = Math.max(bbox[2], lon); bbox[3] = Math.max(bbox[3], lat);
    }
    const terminal = new Map<string, Text | null>();
    for (const p of [...o.patterns].sort((a, b) => at(routeAt, a.routeId) - at(routeAt, b.routeId) || cmp(a.id, b.id))) {
      patternAt.set(p.id, body.patterns.length);
      body.patterns.push({
        route: at(routeAt, p.routeId), ...(p.direction === null ? {} : { direction: p.direction }),
        stops: p.stops.map((s) => at(stopAt, s.stopId)), times: p.stops.flatMap((s) => [s.arrivalS, s.departureS]),
      });
      const last = o.stops.find((s) => s.id === p.stops.at(-1)?.stopId);
      // Without a headsign: the last stop, as in the published GTFS file. A loop ends where it began, which says nothing.
      terminal.set(p.id, last && last.id !== p.stops[0]?.stopId ? nameOf(last.name, LANGS) : null);
    }
    for (const c of [...o.calendars].sort((a, b) => cmp(a.id, b.id))) {
      calendarAt.set(c.id, body.calendars.length);
      const { added, removed } = datesOf(c);
      body.calendars.push({
        op, weekdays: c.weekdays, start: c.start, end: c.end, ...(added.length > 0 ? { added } : {}), ...(removed.length > 0 ? { removed } : {}),
      });
    }
    for (const t of [...o.trips].sort((a, b) => at(patternAt, a.patternId) - at(patternAt, b.patternId) || a.startS - b.startS || cmp(a.id, b.id))) {
      const headsign = pick(t.headsign, LANGS) ?? terminal.get(t.patternId);
      body.trips.push({
        id: t.id, pattern: at(patternAt, t.patternId), calendar: at(calendarAt, t.calendarId), start: t.startS, ...(headsign ? { headsign } : {}),
      });
    }
  }
  const json = JSON.stringify(body);
  const version = createHash('sha256').update(json).digest('hex').slice(0, 16);
  return {
    id, version, json,
    entry: {
      id, name, bbox, version, url: `${LISTED_PATH}/${id}/${version}.json`, validFrom: null, validTo: null,
      counts: { operators: body.operators.length, routes: body.routes.length, stops: body.stops.length, trips: body.trips.length },
      operators: listed,
    },
  };
}

interface Placed { operator: ListedOperator; area: string }
/** By the rows as read: the ones that did not change since the last build are not worked out again. */
const placed = new WeakMap<ListedOperator, Placed | 'skipped'>();

function place(o: ListedOperator): Placed | null {
  let p = placed.get(o);
  if (p === undefined) {
    const s = shown(o);
    const area = s && areaOf(s.stops);
    placed.set(o, p = s && area ? { operator: s, area } : 'skipped');
  }
  return p === 'skipped' ? null : p;
}

/** One file per area with something to show, sorted by id; `skipped`: operators with nothing to show or no stop in Japan. */
export function buildListedAreas(operators: Iterable<ListedOperator>): { areas: BuiltArea[]; skipped: string[] } {
  const byArea = new Map<string, ListedOperator[]>();
  const skipped: string[] = [];
  for (const o of operators) {
    const p = place(o);
    if (!p) { skipped.push(o.id); continue; }
    const list = byArea.get(p.area);
    if (list) list.push(p.operator);
    else byArea.set(p.area, [p.operator]);
  }
  return { areas: [...byArea].sort((a, b) => cmp(a[0], b[0])).map(([id, list]) => buildArea(id, list)), skipped };
}
