/**
 * Builds a timetable file (server#172/#173) for tests with the gtfs
 * service's own writer (gtfs/src/sqlite.ts, which needs only node:sqlite),
 * so the engine is tested against exactly what the service writes.
 */
import { rmSync } from 'node:fs';
import type { PgExtras } from '../../gtfs/src/extras.ts';
import { mergeFeedFiles } from '../../gtfs/src/merge.ts';
import { writeFeedFile } from '../../gtfs/src/sqlite.ts';
import type { ImportModel } from '../../gtfs/src/model.ts';

export type { PgExtras };

export interface FeedSpec {
  key: string;
  operatorId: string;
  stops: { gtfsId: string; pgId: string; slug?: string; name: Record<string, string>; lat: number; lon: number }[];
  route: { gtfsId: string; pgId: string; name: Record<string, string>; shortName: string | null };
  calendar: { gtfsId: string; pgId: string; weekdays: number; startDate: string; endDate: string; added?: [string, string][]; removed?: [string, string][] };
  pattern: { key: string; pgId: string; direction?: 0 | 1; stops: { seq: number; stop: string; arrival: number; departure: number }[] };
  /** The pattern's shape ([lon, lat] points), if any. */
  shape?: { gtfsId: string; pgId: string; points: [number, number][] };
  trips: { gtfsId: string; pgId: string; startTime: number }[];
  /** A feed whose rows are gone from Postgres (server#175): no Postgres ids in the file. */
  withoutRows?: boolean;
  /** The publisher's live data addresses (server#47). */
  realtime?: Record<string, unknown>;
}

/** One feed's file at `path`, its rows carrying the given Postgres ids. */
export function writeTimetableFile(path: string, f: FeedSpec): void {
  const exceptions = [
    ...(f.calendar.added ?? []).map(([startDate, endDate]) => ({ calendarGtfsId: f.calendar.gtfsId, startDate, endDate, type: 'added' as const })),
    ...(f.calendar.removed ?? []).map(([startDate, endDate]) => ({ calendarGtfsId: f.calendar.gtfsId, startDate, endDate, type: 'removed' as const })),
  ];
  const model: ImportModel = {
    agencyName: null, flatFare: null,
    routes: [{ gtfsId: f.route.gtfsId, name: f.route.name, shortName: f.route.shortName, color: null, textColor: null, routeType: 3 }],
    stops: f.stops.map((s) => ({ gtfsId: s.gtfsId, name: s.name, lat: s.lat, lon: s.lon, platformCode: null })),
    shapes: f.shape ? [{ gtfsId: f.shape.gtfsId, points: f.shape.points }] : [],
    calendars: [{ gtfsId: f.calendar.gtfsId, name: f.calendar.gtfsId, weekdays: f.calendar.weekdays, startDate: f.calendar.startDate, endDate: f.calendar.endDate }],
    exceptions,
    patterns: [{
      key: f.pattern.key, routeGtfsId: f.route.gtfsId, shapeGtfsId: f.shape?.gtfsId ?? null, direction: f.pattern.direction ?? null, name: 'p',
      stops: f.pattern.stops.map((s) => ({ stopSequence: s.seq, stopGtfsId: s.stop, arrival: s.arrival, departure: s.departure })),
    }],
    trips: f.trips.map((t) => ({ gtfsId: t.gtfsId, patternKey: f.pattern.key, calendarGtfsId: f.calendar.gtfsId, startTime: t.startTime, headsign: null })),
    findings: [], fatal: [], cuts: [], counts: { tripsInFeed: f.trips.length, stopsInFeed: f.stops.length },
  };
  writeFeedFile(path, {
    key: f.key, organizationId: 'test', feedId: 'feed', prefId: 28, versionId: 'v1', fileUid: 'uid', name: { ja: 'test' },
    timezone: 'Asia/Tokyo', operatorPgId: f.operatorId,
  }, model, f.withoutRows ? {
    routes: new Map(), stops: new Map(), shapes: new Map(), calendars: new Map(), patterns: new Map(), trips: new Map(),
  } : {
    routes: new Map([[f.route.gtfsId, f.route.pgId]]),
    stops: new Map(f.stops.map((s) => [s.gtfsId, s.pgId])),
    shapes: new Map(f.shape ? [[f.shape.gtfsId, f.shape.pgId]] : []),
    calendars: new Map([[f.calendar.gtfsId, f.calendar.pgId]]),
    patterns: new Map([[f.pattern.key, f.pattern.pgId]]),
    trips: new Map(f.trips.map((t) => [t.gtfsId, t.pgId])),
  }, { stops: new Map(f.stops.flatMap((s) => (s.slug === undefined ? [] : [[s.gtfsId, s.slug] as const]))) });
}

/**
 * One feed merged as the gtfs service merges a build (gtfs/src/merge.ts),
 * with its attribution and the Postgres values (operator, routes, codes,
 * slug history) filled in.
 */
export function writeMergedTimetableFile(path: string, f: FeedSpec, extras: PgExtras, attribution: unknown = null): void {
  writeMergedFeeds(path, [f], extras, attribution);
}

type Access = 'open' | 'restricted';

/** Several feeds merged into one build, like writeMergedTimetableFile. */
export function writeMergedFeeds(path: string, feeds: readonly FeedSpec[], extras: PgExtras, attribution: unknown = null, access: Access | ((feedKey: string) => Access) = 'open'): void {
  const paths = feeds.map((_, i) => `${path}.feed${String(i)}`);
  try {
    feeds.forEach((f, i) => { writeTimetableFile(paths[i] ?? '', f); });
    mergeFeedFiles(path, paths.map((p, i) => ({ path: p, attribution, access: typeof access === 'string' ? access : access(feeds[i]?.key ?? ''), realtime: feeds[i]?.realtime ?? null, prefId: 28 })), { build: 'test' }, extras);
  } finally {
    for (const p of paths) rmSync(p, { force: true });
  }
}
