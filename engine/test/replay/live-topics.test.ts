/**
 * The topic stream (server#253): GET /v1/live/stream?topics=… over HTTP on a
 * replayed trip: the first snapshot per topic, route and trip events like
 * the single streams, operator versions, `me`, access lost mid-stream,
 * invisible vs unknown operators, limits, and operator topics while the
 * versions are missing.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { defaultStreamLimits, StreamRegistry, type StreamLimits } from '../../src/live/streams.ts';
import type { RouteView, TripOnlyView } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { OPERATOR, ROUTE, Scenario, Track } from './harness.ts';
import { AUDIENCE, MemoryLiveStore, SseReader, stopId, TokenSigner, type LiveExtras } from './live.ts';
import { STOP_M, germanSchool } from './routes.ts';

const DATE = '2026-11-27';
const TRIP = '00000000-0000-4000-8000-0000000007a1';
const MEMBER = '0f000000-0000-4000-8000-00000000000a';
const OTHER = '0f000000-0000-4000-8000-00000000000b';
const UNKNOWN_OP = '00000000-0000-4000-8000-00000000dead';
const ALL = `me,operator:${OPERATOR},route:${ROUTE},trip:${TRIP}`;

interface Setup {
  s: Scenario;
  live: MemoryLiveStore;
  hub: LiveHub;
  streams: StreamRegistry;
  get(path: string, uid?: string | null): Promise<Response>;
  /** Opens the topic stream and waits for its first messages. */
  open(topics: string, uid?: string): Promise<SseReader>;
  /** A change notification of `table` and the reload it causes. */
  changed(table?: string): Promise<void>;
}

async function setup(opts: { extras?: Partial<LiveExtras>; limits?: Partial<StreamLimits>; failVersions?: boolean } = {}): Promise<Setup> {
  const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
  const live = new MemoryLiveStore(s, { memberships: [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }], ...opts.extras });
  if (opts.failVersions) live.failPart = 'versions';
  const hub = new LiveHub({
    store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, staleAfterS: s.thresholds.staleAfterS,
    debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: 7 * 24 * 3600,
  });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  await hub.listen();
  const signer = new TokenSigner();
  const streams = new StreamRegistry({ ...defaultStreamLimits, minIntervalMs: 0, ...opts.limits });
  const app = createApp({ engine: s.engine, log: silentLogger, live: { hub, verifier: signer.verifier(), streams, log: silentLogger, clientIpHeader: null } });
  const get = (path: string, uid: string | null = MEMBER): Promise<Response> =>
    Promise.resolve(app.request(path, { headers: uid ? { Authorization: `Bearer ${signer.token(uid)}` } : {} }));
  const open = async (topics: string, uid = MEMBER): Promise<SseReader> => {
    const res = await get(`/v1/live/stream?topics=${encodeURIComponent(topics)}`, uid);
    assert.equal(res.status, 200, await (res.status === 200 ? Promise.resolve('') : res.text()));
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const r = new SseReader(res);
    await r.until((x) => x.startsWith('retry: 5000\n\n') && x.length > 'retry: 5000\n\n'.length);
    return r;
  };
  const changed = async (table = 'membership'): Promise<void> => {
    live.notify(table);
    await new Promise((r) => setTimeout(r, 5));
    await hub.reload([]);
    await new Promise((r) => setTimeout(r, 10));
  };
  return { s, live, hub, streams, get, open, changed };
}

type Topical<T> = T & { topic: string };
interface OperatorEvent { topic: string; v: number; versions: { timetable: number; places: number; posts: number } }
interface MeEvent { topic: 'me'; v: number; access: string; follows: string; changed?: string[] }
interface GoneEvent { topic: string; reason: string }

const pause = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('live API: topic stream (server#253)', () => {
  it('sends a first snapshot per topic: route and trip as their streams do, operator versions, me', async () => {
    const t = await setup();
    const r = await t.open(ALL);
    await r.until((x) => ['route', 'trip', 'operator', 'me'].every((e) => x.includes(`event: ${e}\n`)));
    const [route] = r.events('route') as Topical<RouteView>[];
    assert.equal(route?.topic, `route:${ROUTE}`);
    assert.equal(route.v, 1);
    assert.equal(route.trips[0]?.status, 'planned');
    // The same view as the single endpoint, plus the topic.
    const single = await (await t.get(`/v1/live/routes/${ROUTE}`)).json() as RouteView;
    const strip = (o: object): unknown => ({ ...o, topic: undefined, generatedAt: undefined });
    assert.deepEqual(strip(route), strip(single));
    const [trip] = r.events('trip') as Topical<TripOnlyView>[];
    assert.equal(trip?.topic, `trip:${TRIP}`);
    assert.equal(trip.trip.id, TRIP);
    assert.deepEqual(r.events('operator'), [{ topic: `operator:${OPERATOR}`, v: 1, versions: { timetable: 0, places: 0, posts: 0 } }]);
    const [me] = r.events('me') as MeEvent[];
    assert.equal(me?.topic, 'me');
    assert.match(me.access, /^[A-Za-z0-9_-]{16}$/);
    assert.match(me.follows, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(me.changed, undefined, 'the first one has no "changed"');
    assert.equal(t.streams.size, 1, 'one connection, one slot');
    await r.cancel();
    await pause();
    assert.equal(t.streams.size, 0);
  });

  it('route and trip topics follow the bus: changed trips only for routes, the whole trip for trips', async () => {
    const t = await setup();
    const r = await t.open(`route:${ROUTE},trip:${TRIP}`);
    await r.until((x) => x.includes('event: trip\n'));
    const track = new Track(t.s.shape, new Date(t.s.tripStart(TRIP).getTime() - 60_000));
    track.dwell(120).drive(STOP_M[2] - 5, 30).dwell(30).drive(1200, 30);
    await t.s.feed(track.fixes);
    await r.until(() => (r.events('trip').at(-1) as TripOnlyView | undefined)?.trip.status === 'active'
      && (r.events('route').at(-1) as RouteView | undefined)?.trips[0]?.status === 'active');
    const later = r.events('route').slice(1) as Topical<RouteView & { partial?: boolean }>[];
    assert.ok(later.length > 0 && later.every((e) => e.partial === true && e.topic === `route:${ROUTE}`));
    assert.ok((r.events('trip') as Topical<TripOnlyView>[]).every((e) => e.topic === `trip:${TRIP}` && e.trip.id === TRIP));
    await r.cancel();
  });

  it('operator: an event when its counters change, nothing for other changes', async () => {
    const t = await setup();
    const r = await t.open(`me,operator:${OPERATOR}`);
    await r.until((x) => x.includes('event: operator\n') && x.includes('event: me\n'));
    t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: 2, places: 1, posts: 5 }];
    await t.changed('catalog_version');
    await r.until(() => r.events('operator').length === 2);
    assert.deepEqual((r.events('operator') as OperatorEvent[])[1], { topic: `operator:${OPERATOR}`, v: 1, versions: { timetable: 2, places: 1, posts: 5 } });
    // A reload of another part (all topics rebuilt): nothing new to send.
    await t.changed('route');
    await t.changed('catalog_version');
    await pause(50);
    assert.equal(r.events('operator').length, 2);
    assert.equal(r.events('me').length, 1);
    await r.cancel();
  });

  it('me: an event when the viewer\'s own access or follows change, with what changed', async () => {
    const t = await setup();
    const r = await t.open('me');
    await r.until((x) => x.includes('event: me\n'));
    // Another viewer's change: nothing.
    t.live.extras.memberships.push({ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR });
    await t.changed();
    await pause(30);
    assert.equal(r.events('me').length, 1);
    // A live trip for the viewer's audience: access.
    t.live.extras.tripAudiences = [{ tripInstanceId: '00000000-0000-4000-8000-0000000007b1', audienceId: AUDIENCE, canSeeMap: true }];
    await t.changed('trip_instance_audience');
    await r.until(() => r.events('me').length === 2);
    assert.deepEqual((r.events('me') as MeEvent[])[1]?.changed, ['access']);
    // A route of the viewer's audience made map-level: access (the route's level).
    t.live.extras.visibility = 'invited_map';
    t.live.extras.audienceRoutes = [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }];
    await t.changed('audience_route');
    await r.until(() => r.events('me').length === 3);
    assert.deepEqual((r.events('me') as MeEvent[])[2]?.changed, ['access']);
    // A follow: follows (picked up by the follows reload).
    t.live.extras.subscriptions = [{
      deviceId: MEMBER, stopId: stopId(2), scope: 'stop', routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false,
    }];
    t.live.extras.followedStops = [{ deviceId: MEMBER, operatorId: OPERATOR, stopId: stopId(2) }];
    await t.changed('subscription');
    await r.until(() => r.events('me').length === 4);
    const last = (r.events('me') as MeEvent[])[3];
    assert.deepEqual(last?.changed, ['follows']);
    assert.equal(last.access, (r.events('me') as MeEvent[])[2]?.access);
    await r.cancel();
  });

  it('access lost mid-stream: one "gone" per topic lost, the stream stays for the others', async () => {
    const t = await setup();
    const r = await t.open(ALL);
    await r.until((x) => x.includes('event: me\n'));
    t.live.extras.memberships = [];
    await t.changed();
    await r.until(() => r.events('gone').length === 3 && r.events('me').length === 2);
    assert.deepEqual(
      (r.events('gone') as GoneEvent[]).map((g) => g.topic).sort(),
      [`operator:${OPERATOR}`, `route:${ROUTE}`, `trip:${TRIP}`],
    );
    assert.ok((r.events('gone') as GoneEvent[]).every((g) => g.reason === 'not_found'));
    assert.deepEqual((r.events('me') as MeEvent[])[1]?.changed, ['access']);
    assert.equal(r.events('end').length, 0, 'still open for me');
    // Access back: the lost topics stay dropped (the app opens a new stream with them).
    const routeEvents = r.events('route').length;
    t.live.extras.memberships = [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }];
    await t.changed();
    await r.until(() => r.events('me').length === 3);
    assert.equal(r.events('route').length, routeEvents);
    assert.equal(t.streams.size, 1);
    await r.cancel();
  });

  it('ends with "not_found" when the last topic is gone', async () => {
    const t = await setup();
    const r = await t.open(`route:${ROUTE},operator:${OPERATOR}`);
    await r.until((x) => x.includes('event: operator\n'));
    t.live.extras.memberships = [];
    await t.changed();
    await r.until((x) => x.includes('event: end'));
    assert.equal(r.events('gone').length, 2);
    assert.deepEqual(r.events('end'), [{ reason: 'not_found' }]);
    await pause();
    assert.equal(t.streams.size, 0);
  });

  it('a hidden operator answers exactly like an unknown one; a stream with no visible topic is 404', async () => {
    const t = await setup();
    const hidden = await t.open(`me,operator:${OPERATOR}`, OTHER);
    const unknown = await t.open(`me,operator:${UNKNOWN_OP}`, OTHER);
    await hidden.until((x) => x.includes('event: gone'));
    await unknown.until((x) => x.includes('event: gone'));
    assert.deepEqual(hidden.events('gone'), [{ topic: `operator:${OPERATOR}`, reason: 'not_found' }]);
    assert.deepEqual(unknown.events('gone'), [{ topic: `operator:${UNKNOWN_OP}`, reason: 'not_found' }]);
    await hidden.cancel();
    await unknown.cancel();
    const a = await t.get(`/v1/live/stream?topics=operator:${OPERATOR}`, OTHER);
    const b = await t.get(`/v1/live/stream?topics=operator:${UNKNOWN_OP}`, OTHER);
    assert.equal(a.status, 404);
    assert.equal(b.status, 404);
    assert.equal(await a.text(), await b.text());
    // An unknown ref is not found too.
    assert.equal((await t.get(`/v1/live/stream?topics=${encodeURIComponent('1234567890123-feed:R1')}`)).status, 400, 'route kind needed');
    assert.equal((await t.get(`/v1/live/stream?topics=${encodeURIComponent('route:1234567890123-feed:R1')}`)).status, 404);
    await pause();
    assert.equal(t.streams.size, 0);
  });

  it('operator topics while the catalog versions are missing: the stream works, versions come once loaded', async () => {
    const t = await setup({ failVersions: true });
    assert.equal(t.hub.catalogVersions(), null);
    const res = await t.get(`/v1/live/stream?topics=operator:${OPERATOR}`);
    assert.equal(res.status, 200, 'not 503: the operator is visible, its versions just wait');
    const r = new SseReader(res);
    await r.until((x) => x.startsWith('retry: 5000\n\n'));
    await pause(30);
    assert.equal(r.events('operator').length, 0, 'nothing until loaded');
    t.live.failPart = null;
    t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: 1, places: 0, posts: 0 }];
    await t.changed('catalog_version');
    await r.until((x) => x.includes('event: operator\n'));
    assert.deepEqual((r.events('operator') as OperatorEvent[])[0]?.versions, { timetable: 1, places: 0, posts: 0 });
    await r.cancel();
  });

  it('counts once in the per-user limit; 400 for a malformed list, 401 without a token', async () => {
    const t = await setup({ limits: { maxPerUser: 1 } });
    const r = await t.open(ALL);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}/stream`)).status, 429);
    assert.equal((await t.get(`/v1/live/stream?topics=me`)).status, 429);
    await r.cancel();
    await pause();
    const many = Array.from({ length: 101 }, (_, i) => `trip:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    for (const q of ['', '?topics=', `?topics=${many}`, '?topics=bus:1', '?topics=me:x', '?topics=trip:op-1', '?topics=me,,me', '?topics=me&topics=me']) {
      const res = await t.get(`/v1/live/stream${q}`);
      assert.equal(res.status, 400, q);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await t.get('/v1/live/stream?topics=me', null)).status, 401);
    assert.equal(t.streams.size, 0);
  });

  it('ends with "unavailable" when the data goes stale, like the single streams', async () => {
    const t = await setup({ limits: { heartbeatS: 1 } });
    const r = await t.open('me');
    // Seven days and a bit later without a good reload.
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 8 * 24 * 3600 * 1000));
    await r.until((x) => x.includes('event: end'), 2500);
    assert.deepEqual(r.events('end'), [{ reason: 'unavailable' }]);
  });
});
