/**
 * A publisher's own notices to riders, from its GTFS-Realtime alerts
 * (server#91): a closed stop, a detour, no buses over New Year.
 *
 * What the open feeds taught (survey of 2026-12, on the issue):
 * - One message often comes as many alerts, one per trip. So alerts with the
 *   same text are one notice here, whatever their ids.
 * - Ended alerts stay in the file, and a file can be months old and still
 *   right. So the alert's own period decides, never the age of the file.
 * - Advertising ("pay by card") is valid for years, everything useful for
 *   months at most; cause and effect are often wrong. So a notice valid for
 *   more than a year, or without an end, is left out, and cause and effect
 *   are not used.
 *
 * The text comes from outside: plain text only (tags and control characters
 * are taken out), cut to a length, and a link only if it is https to a named
 * host. Clients still show it as text, never as markup.
 */
import { createHash } from 'node:crypto';
import type { I18nText } from '../alerts/types.ts';
import { stableRef } from '../ref.ts';
import type { RtAlert, RtFeed, RtText } from './read.ts';

/** Longest title and text (characters); the longest of the survey had 23 and 133. */
export const MAX_TITLE = 120;
export const MAX_BODY = 1000;
const MAX_URL = 500;
/** Longer, or without an end: not news, but advertising or a forgotten entry. */
export const MAX_VALID_S = 366 * 24 * 3600;
/**
 * At most this many alerts of a file are looked at, this many routes and
 * trips they are about (a stop counts for every route that serves it), and
 * this many different stops: the lookups must not hold up the Engine.
 */
export const MAX_ALERTS = 2000;
export const MAX_NAMED = 10_000;
export const MAX_STOPS = 1000;
/** Of a text's translations only the first ones are looked at, and per language at most two. */
const MAX_TRANSLATIONS = 20;
/** At most this many notices on a route or stop. */
export const MAX_NOTICES = 10;

/** What the notices need of the timetable. */
export interface NoticeTimetable {
  trip(feedKey: string, gtfsId: string): { ref: string; pattern: { routeId: string } } | undefined;
  hasRoute(feedKey: string, gtfsId: string): boolean;
  /** Refs of the routes that serve the stop. */
  routesAt(feedKey: string, stopGtfsId: string): readonly string[];
  /** How many trips the route has in the timetable. */
  tripCount(feedKey: string, routeGtfsId: string): number;
}

/** What a notice says of one route; null: all its trips, all its stops. */
interface OnRoute { trips: Set<string> | null; stops: Set<string> | null }
interface Target { everywhere: boolean; routes: Map<string, OnRoute> }
interface Period { startMs: number | null; endMs: number | null }

/** One text, with everything it was said about. */
export interface Notice {
  id: string;
  title: I18nText;
  body: I18nText;
  url: I18nText;
  parts: { periods: Period[]; target: Target }[];
}

/** A notice in the live API. */
export interface NoticeView {
  /** Stays while the publisher keeps the alert's id. */
  id: string;
  /** By language, only `ja` and `en`; either of title and body can be empty (`{}`), never both. */
  title: I18nText;
  body: I18nText;
  /** An https address by language; {} without one. */
  url: I18nText;
  /** When it ends, as far as the publisher says now. */
  endsAt: string;
  /** Route views only: it is about these trips (refs), not all of the route. */
  tripIds?: string[];
  /** Stop views only: the routes at this stop that it is about. */
  routeIds?: string[];
}

// Line breaks and tabs are kept (and tidied below); the rest is invisible or changes how the text around it is drawn.
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
const TAG = /<\/?[a-z][^<>]*>/gi;
const COMMENT = /<!--(?:-?>|[\s\S]*?(?:-->|$))/g;
/** A usual tag cut off at the end of the text. */
const CUT_TAG = /<\/?(?:(?:br|img|div|span|font|strong)\s*\/?|[a-z]+\s+[a-z-]+\s*=[^<>]*)$/i;

/** `s` as plain text of at most `max` characters; '' if nothing is left. */
export function plainText(s: string, max: number, oneLine = false): string {
  // Cut first, generously: what follows must not work on megabytes.
  let t = s.slice(0, max * 8).replace(INVISIBLE, '').replace(COMMENT, '').replace(/<br\s*\/?>/gi, '\n');
  // Again until nothing changes: taking out one tag can join two halves to another.
  for (let n = 0; n < 5; n++) {
    const less = t.replace(TAG, '');
    if (less === t) break;
    t = less;
  }
  // What could still begin a tag gets the wide bracket: it reads the same (A＜B) and begins none.
  t = t.replace(CUT_TAG, '').replace(/<(?=[a-z/!?])/gi, '＜');
  t = t.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/[^\S\n\u3000]+/g, ' ');
  t = (oneLine ? t.split('\n').map((l) => l.trim()).filter((l) => l !== '').join(' ') : t.replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n')).trim();
  const chars = Array.from(t); // whole characters, not halves of an emoji
  return chars.length <= max ? t : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** `ja` and `en`, the app's languages; a text that names none is Japanese. Readings (`ja-Hrkt`) are left out. */
function languageOf(tag: string | undefined): 'ja' | 'en' | null {
  const [language, ...rest] = (tag ?? '').trim().toLowerCase().split(/[-_]/);
  if (language === '') return 'ja';
  if (language === 'ja') return rest.some((r) => r === 'hrkt' || r === 'hira' || r === 'kana' || r === 'latn') ? null : 'ja';
  return language === 'en' ? 'en' : null;
}

function texts(t: RtText | undefined, clean: (s: string) => string): I18nText {
  const out: I18nText = {};
  const tries = { ja: 2, en: 2 };
  for (const { text, language } of t?.translation.slice(0, MAX_TRANSLATIONS) ?? []) {
    const l = languageOf(language);
    if (l === null || text === undefined || out[l] !== undefined || tries[l]-- <= 0) continue;
    const s = clean(text);
    if (s !== '') out[l] = s;
  }
  return out;
}

/** The address if a rider may be sent there: https, a host name of the internet, no user name; else ''. */
export function safeLink(raw: string): string {
  if (raw.length > MAX_URL) return '';
  const url = URL.parse(raw.trim());
  if (url?.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return '';
  // A name with a dot whose last part has a letter: no address in numbers, no name of a local network.
  if (!/^[a-z0-9.-]+\.[a-z][a-z0-9-]+$/.test(url.hostname) || /\.(local|localhost|internal|lan|home|arpa)$/.test(url.hostname)) return '';
  return url.href.length > MAX_URL ? '' : url.href;
}

const periodsOf = (a: RtAlert): Period[] => a.activePeriod.map((p) => ({
  startMs: p.start !== undefined && p.start > 0 ? p.start * 1000 : null,
  endMs: p.end !== undefined && p.end > 0 ? p.end * 1000 : null,
}));

/** When the period that counts now ends (ms); null: none does, or it is valid for too long. */
function activeUntil(periods: readonly Period[], now: number): number | null {
  let until: number | null = null;
  for (const { startMs, endMs } of periods) {
    if (endMs === null || endMs <= now || (startMs !== null && startMs > now)) continue;
    // Without a start, what is left counts.
    if (endMs - (startMs ?? now) > MAX_VALID_S * 1000) continue;
    until = Math.max(until ?? 0, endMs);
  }
  return until;
}

function widen(target: Target, routeId: string, trip: string | null, stop: string | null): void {
  let r = target.routes.get(routeId);
  if (!r) target.routes.set(routeId, r = { trips: new Set(), stops: new Set() });
  if (trip === null) r.trips = null;
  else r.trips?.add(trip);
  if (stop === null) r.stops = null;
  else r.stops?.add(stop);
}

type Entity = RtAlert['informedEntity'][number];

/** `t`, asked once per id: a file names the same few routes, trips and stops again and again. */
function remembering(t: NoticeTimetable, feedKey: string): NoticeTimetable & { stops: number } {
  const once = <T>(find: (id: string) => T): ((id: string) => T) => {
    const known = new Map<string, T>();
    return (id) => {
      if (!known.has(id)) known.set(id, find(id));
      return known.get(id) as T;
    };
  };
  const trip = once((id) => t.trip(feedKey, id));
  const hasRoute = once((id) => t.hasRoute(feedKey, id));
  const out = { stops: 0, trip: (_: string, id: string) => trip(id), hasRoute: (_: string, id: string) => hasRoute(id), routesAt: (_: string, id: string) => routesAt(id), tripCount: t.tripCount.bind(t) };
  const routesAt = once((id) => (++out.stops > MAX_STOPS ? [] : t.routesAt(feedKey, id)));
  return out;
}

/** Bus, trolleybus and their extended types: a notice for all trains is not for these riders. */
const isBus = (type: number): boolean => type === 3 || type === 11 || (type >= 200 && type < 300) || (type >= 700 && type < 900);

/**
 * Whom an entity names: the most exact field decides. What the timetable
 * does not have names nobody: an old route id must not make it a notice for
 * the whole operator. Returns how many routes or trips it added.
 */
function resolve(target: Target, feedKey: string, e: Entity, timetable: NoticeTimetable): number {
  const stop = e.stopId ? stableRef(feedKey, e.stopId) ?? null : null;
  const routeGtfsId = e.routeId || e.trip?.routeId;
  if (e.trip?.tripId) {
    const trip = timetable.trip(feedKey, e.trip.tripId);
    if (trip) widen(target, trip.pattern.routeId, trip.ref, stop);
  } else if (e.trip?.startTime) {
    // One bus, but not which: shown for the whole route, it would mislead.
  } else if (routeGtfsId) {
    const route = timetable.hasRoute(feedKey, routeGtfsId) ? stableRef(feedKey, routeGtfsId) : undefined;
    if (route !== undefined) widen(target, route, null, stop);
  } else if (e.stopId) {
    const routes = timetable.routesAt(feedKey, e.stopId);
    for (const route of routes) widen(target, route, null, stop);
    return Math.max(1, routes.length);
  } else if (e.trip) {
    // A trip it does not name: nobody, not everybody.
  } else if (e.routeType !== undefined ? isBus(e.routeType) : e.agencyId) target.everywhere = true;
  return 1;
}

/** The notices of a file, equal texts joined. Those that are over or not yet valid too: `noticesOn` looks at the time. */
export function readNotices(feedKey: string, feed: RtFeed, timetable: NoticeTimetable): Notice[] {
  const byText = new Map<string, Notice>();
  const found = remembering(timetable, feedKey);
  let left = MAX_NAMED;
  // Some give every alert the same id: then the text names the notice.
  const ids = new Set<string>();
  const repeated = new Set<string>();
  for (const { id } of feed.entity) if (id !== undefined) (ids.has(id) ? repeated : ids).add(id);
  for (const { id, alert } of feed.entity.filter((e) => e.alert !== undefined).slice(0, MAX_ALERTS)) {
    if (!alert) continue;
    const title = texts(alert.headerText, (s) => plainText(s, MAX_TITLE, true));
    const body = texts(alert.descriptionText, (s) => plainText(s, MAX_BODY));
    if (Object.keys(title).length === 0 && Object.keys(body).length === 0) continue;
    const target: Target = { everywhere: false, routes: new Map() };
    for (const e of alert.informedEntity) {
      if (left <= 0) break;
      left -= resolve(target, feedKey, e, found);
    }
    if (!target.everywhere && target.routes.size === 0) continue;
    const url = texts(alert.url, safeLink);
    const key = JSON.stringify([title, body, url]);
    let notice = byText.get(key);
    if (!notice) {
      const name = createHash('sha256').update(`${feedKey}\n${id === undefined || repeated.has(id) ? key : id}`).digest('base64url').slice(0, 16);
      byText.set(key, notice = { id: name, title, body, url, parts: [] });
    }
    notice.parts.push({ periods: periodsOf(alert), target });
  }
  return [...byText.values()];
}

/** The parts of a notice that count now, and until when (ms). */
function active(n: Notice, now: number): { targets: Target[]; until: number } {
  const targets: Target[] = [];
  let until = 0;
  for (const p of n.parts) {
    const end = activeUntil(p.periods, now);
    if (end === null) continue;
    targets.push(p.target);
    until = Math.max(until, end);
  }
  return { targets, until };
}

/** Which parts of which notices count now, as one text: it changes when one begins or ends. */
export function activeKey(notices: readonly Notice[], now: number): string {
  return notices.map((n) => n.parts.map((p) => (activeUntil(p.periods, now) === null ? '-' : '+')).join('')).join('|');
}

const view = (n: Notice, until: number): NoticeView => ({ id: n.id, title: n.title, body: n.body, url: n.url, endsAt: new Date(until).toISOString() });

/** The one that ends first comes first: what holds for months can wait. */
const cut = (views: NoticeView[]): NoticeView[] => views.sort((a, b) => a.endsAt.localeCompare(b.endsAt) || a.id.localeCompare(b.id)).slice(0, MAX_NOTICES);

/** The notices about a route now. `tripCount`: how many trips it has; a notice that names them all is about the route. */
export function noticesOnRoute(notices: readonly Notice[], routeId: string, now: number, tripCount: () => number): NoticeView[] {
  const out: NoticeView[] = [];
  for (const n of notices) {
    let trips: Set<string> | null = new Set();
    let until = 0;
    for (const p of n.parts) {
      const on = p.target.everywhere ? { trips: null } : p.target.routes.get(routeId);
      const end = on ? activeUntil(p.periods, now) : null;
      if (!on || end === null) continue;
      until = Math.max(until, end);
      if (on.trips === null) trips = null;
      else if (trips !== null) for (const t of on.trips) trips.add(t);
    }
    if (until === 0) continue;
    out.push({ ...view(n, until), ...(trips === null || trips.size >= tripCount() ? {} : { tripIds: [...trips].sort() }) });
  }
  return cut(out);
}

/** The notices about a stop now, on those of `routeIds` (the routes that serve it) they are about. */
export function noticesAtStop(notices: readonly Notice[], stopId: string, routeIds: readonly string[], now: number): NoticeView[] {
  const out: NoticeView[] = [];
  for (const n of notices) {
    const { targets, until } = active(n, now);
    const on = routeIds.filter((r) => targets.some((t) => {
      if (t.everywhere) return true;
      const route = t.routes.get(r);
      return route !== undefined && (route.stops === null || route.stops.has(stopId));
    }));
    if (on.length > 0) out.push({ ...view(n, until), routeIds: on });
  }
  return cut(out);
}
