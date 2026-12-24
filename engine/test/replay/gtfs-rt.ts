/**
 * GTFS-Realtime test helpers (server#45): the static file of a replay
 * scenario, written by the gtfs service's own exporter, and the realtime
 * feeds over HTTP, read with the official package.
 */
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { buildFeed, type BuiltFeed } from '../../../gtfs/src/export/build.ts';
import type { ExportSource } from '../../../gtfs/src/export/timetable.ts';
import type { FeedStore, PublishedFeed, RoutePost } from '../../src/gtfs-rt/feeds.ts';
import { PublishedFeeds } from '../../src/gtfs-rt/feeds.ts';
import { createApp } from '../../src/http/app.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { StreamRegistry, defaultStreamLimits } from '../../src/live/streams.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { silentLogger } from '../../src/log.ts';
import { Scenario, type RouteDef } from './harness.ts';
import { MemoryLiveStore, type LiveExtras } from './live.ts';

const { transit_realtime: rt } = GtfsRealtimeBindings;
export type Decoded = InstanceType<typeof rt.FeedMessage>;
export const decode = (pb: Uint8Array): Decoded => rt.FeedMessage.decode(pb);

export const CODE = 'abc1234';
const CALENDAR = 'cal-1';
const day = (from: string, n: number): string => new Date(Date.parse(`${from}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The scenario's timetable as the exporter reads it, every day from `from` for 90 days. */
export function exportSource(s: Scenario, snapshot: LiveSnapshot, from: string): ExportSource {
  const operator = snapshot.operators[0];
  if (!operator) throw new Error('no operator');
  let m = 0;
  const points = s.def.shape.map((p, i) => {
    const before = s.def.shape[i - 1];
    if (before) m += Math.hypot(p.x - before.x, p.y - before.y);
    const at = s.plane.toLonLat(p);
    return { lat: at.lat, lon: at.lon, dist: m };
  });
  const to = day(from, 91);
  return {
    operator: { id: operator.id, name: { ja: 'みほん町', en: 'Mihon Town' }, timezone: operator.timezone },
    publication: { licence: 'CC-BY-4.0', corporateNumber: null, website: 'https://example.org/', phone: null, contactEmail: null },
    from, to, holidaysTo: to,
    routes: snapshot.routes.map((r) => ({ id: r.id, gtfsId: 'route/1', name: { ja: '循環線', en: 'Loop' }, shortName: r.shortName, color: null, textColor: null, type: 3, fareKind: 'free' as const, fareYen: null })),
    stops: snapshot.stops.map((x) => ({ id: x.id, gtfsId: null, name: { ja: x.slug, en: x.slug }, lat: x.lat, lon: x.lon, platformCode: null })),
    shapes: [{ id: 'shape-1', gtfsId: null, points }],
    patterns: snapshot.patterns.map((p) => ({
      id: p.id, name: p.id, direction: 0,
      stops: snapshot.patternStops.filter((x) => x.patternId === p.id).map((x) => ({ sequence: x.sequence, stopId: x.stopId, arrival: x.arrivalOffsetS, departure: x.departureOffsetS, dist: null })),
    })),
    calendars: [{ id: CALENDAR, gtfsId: null, name: '毎日', weekdays: 127, startDate: '2026-04-01', endDate: '2027-12-31' }],
    days: Array.from({ length: 92 }, (_, i) => ({ calendarId: CALENDAR, day: day(from, i), regular: true, runs: true })),
    trips: snapshot.trips.map((t) => ({
      id: t.id, gtfsId: null, patternId: t.patternId, routeId: snapshot.routes[0]?.id ?? '', calendarId: CALENDAR, shapeId: 'shape-1', startTime: t.startTimeS, headsign: null,
    })),
  };
}

export class MemoryFeedStore implements FeedStore {
  feeds: PublishedFeed[] = [];
  posts: RoutePost[] = [];
  loads: string[][] = [];
  fail = false;
  /** The index cannot be read. */
  failIndex = false;
  failPosts = false;
  #changed: (() => void) | null = null;
  publishedFeeds(): Promise<Omit<PublishedFeed, 'index'>[]> { return this.fail ? Promise.reject(new Error('down')) : Promise.resolve([...this.feeds]); }
  loadFeeds(codes: readonly string[]): Promise<PublishedFeed[]> { this.loads.push([...codes]); return this.failIndex ? Promise.reject(new Error('too slow')) : Promise.resolve(this.feeds.filter((f) => codes.includes(f.code))); }
  routePosts(operatorIds: readonly string[]): Promise<RoutePost[]> { return this.failPosts ? Promise.reject(new Error('no posts')) : Promise.resolve(this.posts.filter((p) => operatorIds.includes(p.operatorId))); }
  listenFeedChanges(onChange: () => void): Promise<() => Promise<void>> { this.#changed = onChange; return Promise.resolve(() => Promise.resolve()); }
  notify(): void { this.#changed?.(); }
}

export interface RtSetup {
  s: Scenario;
  live: MemoryLiveStore;
  hub: LiveHub;
  store: MemoryFeedStore;
  feeds: PublishedFeeds;
  built: BuiltFeed;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
  /** The feed as a consumer reads it. */
  read(kind: string): Promise<Decoded>;
  /** Reload after a change in the database. */
  changed(): Promise<void>;
}

/** A public route with its published file, `from` the file's first day. */
export async function rtSetup(def: RouteDef, from: string, extras: Partial<LiveExtras> = {}): Promise<RtSetup> {
  const s = await Scenario.create(def);
  const live = new MemoryLiveStore(s, { visibility: 'public', ...extras });
  const hub = new LiveHub({
    store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, withheld: (id) => s.engine.withheld(id),
    atStartStop: (id) => s.engine.atStartStop(id), staleAfterS: s.thresholds.staleAfterS, debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: 7 * 24 * 3600,
  });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  await hub.listen();
  const built = buildFeed(exportSource(s, await live.loadLiveSnapshot(), from), 'v1');
  const store = new MemoryFeedStore();
  store.feeds = [{ code: CODE, operatorId: s.engine.trips.values().next().value?.instance.operatorId ?? '', version: 'v1', row: '1', index: built.realtime }];
  const feeds = new PublishedFeeds({ store, log: silentLogger, now: () => s.clock.now(), maxAgeS: 7 * 24 * 3600, debounceMs: 0 });
  await feeds.refresh();
  const app = createApp({
    engine: s.engine, log: silentLogger, gtfsRt: feeds,
    live: { hub, verifier: null, streams: new StreamRegistry(defaultStreamLimits), log: silentLogger },
  });
  const get = (path: string, headers: Record<string, string> = {}): Promise<Response> => Promise.resolve(app.request(path, { headers }));
  return {
    s, live, hub, store, feeds, built, get,
    read: async (kind) => decode(new Uint8Array(await (await get(`/v1/public/gtfs-rt/${CODE}/${kind}.pb`)).arrayBuffer())),
    changed: async () => {
      live.notify();
      await new Promise((r) => { setTimeout(r, 5); });
      await hub.reload();
    },
  };
}
