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
import type { OpenShift } from '../../src/core/shifts.ts';
import { AccessIndex } from '../../src/live/access.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { defaultStreamLimits, StreamRegistry, type StreamLimits } from '../../src/live/streams.ts';
import type { SearchCatalogue } from '../../src/live/topics.ts';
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
const EDITOR = '0f000000-0000-4000-8000-00000000000e';

interface StaffEvent { topic: string; v: number; trips: number; positions: number; shifts: number; feed: number; messages: number }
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

async function setup(opts: { extras?: Partial<LiveExtras>; limits?: Partial<StreamLimits>; failVersions?: boolean; shifts?: () => readonly OpenShift[]; search?: SearchCatalogue } = {}): Promise<Setup> {
  const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
  const live = new MemoryLiveStore(s, { memberships: [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }], ...opts.extras });
  if (opts.failVersions) live.failPart = 'versions';
  const hub = new LiveHub({
    store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, staleAfterS: s.thresholds.staleAfterS,
    debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: 7 * 24 * 3600,
    shifts: opts.shifts ?? (() => []),
  });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  await hub.listen();
  const signer = new TokenSigner();
  const streams = new StreamRegistry({ ...defaultStreamLimits, minIntervalMs: 0, ...opts.limits });
  const app = createApp({ engine: s.engine, log: silentLogger, live: { hub, verifier: signer.verifier(), streams, log: silentLogger, clientIpHeader: null, ...(opts.search ? { search: opts.search } : {}) } });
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
interface MeEvent {
  topic: 'me'; v: number; access: string; trips: string; follows: string; changed?: string[];
  followedStops: { id: string; location: [number, number] }[];
}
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
    assert.match(me.trips, /^[A-Za-z0-9_-]{16}$/);
    assert.match(me.follows, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(me.changed, undefined, 'the first one has no "changed"');
    assert.deepEqual(me.followedStops, [], 'no followed stops');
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

  it('search: the version of the listed area files, for anyone, when it changes (server#113)', async () => {
    let etag: string | null = null;
    const listeners = new Set<() => void>();
    const set = (v: string | null): void => { etag = v; for (const l of listeners) l(); };
    const t = await setup({ search: { catalogue: () => (etag === null ? null : { etag }), onChange: (l) => { listeners.add(l); return () => { listeners.delete(l); }; } } });
    const r = await t.open('me,search', OTHER);
    await r.until((x) => x.includes('event: me\n'));
    assert.equal(r.events('search').length, 0, 'not loaded yet');
    set('"aaaa"');
    await r.until(() => r.events('search').length === 1);
    set('"aaaa"');
    await pause(30);
    set('"bbbb"');
    await r.until(() => r.events('search').length === 2);
    assert.deepEqual(r.events('search'), [{ topic: 'search', v: 1, catalogue: 'aaaa' }, { topic: 'search', v: 1, catalogue: 'bbbb' }]);
    const second = await t.open('search', OTHER);
    await second.until(() => second.events('search').length === 1);
    await second.cancel();
    await r.cancel();
    await pause(30);
    assert.equal(listeners.size, 0, 'no listener is left behind');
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
    // A live trip (a tour) for the viewer's audience: trips (the app reloads its tours only).
    t.live.extras.tripAudiences = [{ tripInstanceId: '00000000-0000-4000-8000-0000000007b1', audienceId: AUDIENCE, canSeeMap: true }];
    await t.changed('trip_instance_audience');
    await r.until(() => r.events('me').length === 2);
    assert.deepEqual((r.events('me') as MeEvent[])[1]?.changed, ['trips']);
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
    // The followed stop's location comes with it (server#311: route views no longer carry it).
    assert.deepEqual(last.followedStops.map((f) => f.id), [stopId(2)]);
    assert.ok(last.followedStops[0]?.location.every((x) => typeof x === 'number'));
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

  it('part=live: route topics carry only the trips around now, as GET …?part=live (server#311)', async () => {
    const t = await setup();
    const r = await t.open(`route:${ROUTE}`);
    await r.until((x) => x.includes('event: route\n'));
    await r.cancel();
    const res = await t.get(`/v1/live/stream?topics=${encodeURIComponent(`route:${ROUTE}`)}&part=live`);
    assert.equal(res.status, 200);
    const live = new SseReader(res);
    await live.until((x) => x.includes('event: route\n'));
    const [route] = live.events('route') as Topical<RouteView>[];
    assert.equal(route?.part, 'live');
    const single = await (await t.get(`/v1/live/routes/${ROUTE}?part=live`)).json() as RouteView;
    const strip = (o: object): unknown => ({ ...o, topic: undefined, generatedAt: undefined });
    assert.deepEqual(strip(route), strip(single));
    await live.cancel();
    await pause();
    for (const q of ['part=day', 'part=x', 'part=live&part=live']) {
      assert.equal((await t.get(`/v1/live/stream?topics=me&${q}`)).status, 400, q);
      assert.equal((await t.get(`/v1/live/routes/${ROUTE}/stream?${q}`)).status, 400, q);
    }
  });

  it('counts once in the per-user limit; 400 for a malformed list, 401 without a token', async () => {
    const t = await setup({ limits: { maxPerUser: 1 } });
    const r = await t.open(ALL);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}/stream`)).status, 429);
    assert.equal((await t.get(`/v1/live/stream?topics=me`)).status, 429);
    await r.cancel();
    await pause();
    const views = Array.from({ length: 21 }, (_, i) => `trip:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    const twenty = Array.from({ length: 20 }, (_, i) => `trip:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    const ok = await t.get(`/v1/live/stream?topics=${twenty},me`);
    assert.equal(ok.status, 200, '20 route and trip topics are fine');
    await ok.body?.cancel();
    await pause();
    const many = Array.from({ length: 101 }, (_, i) => `trip:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    for (const q of ['', '?topics=', `?topics=${many}`, `?topics=${views}`, '?topics=bus:1', '?topics=me:x', '?topics=trip:op-1', '?topics=me,,me', '?topics=me&topics=me']) {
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
  it('at its limit a client gets 429 before any view is built; a 404 frees its slot', async () => {
    const t = await setup({ limits: { maxPerUser: 1 } });
    // 404 (nothing visible): the slot is released at once.
    assert.equal((await t.get(`/v1/live/stream?topics=operator:${UNKNOWN_OP}`)).status, 404);
    assert.equal(t.streams.size, 0);
    const r = await t.open('me');
    let builds = 0;
    const context = t.hub.context.bind(t.hub);
    t.hub.context = () => { builds++; return context(); };
    assert.equal((await t.get(`/v1/live/stream?topics=${ALL}`)).status, 429);
    assert.equal(builds, 1, 'only the cheap readiness check, no views');
    t.hub.context = context;
    await r.cancel();
  });

  it('a topic whose build throws is skipped and tried again; the others are sent', async () => {
    const t = await setup();
    const r = await t.open(`me,operator:${OPERATOR}`);
    await r.until((x) => x.includes('event: operator\n') && x.includes('event: me\n'));
    const versions = t.hub.catalogVersions.bind(t.hub);
    t.hub.catalogVersions = () => { throw new Error('boom'); };
    t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: 4, places: 0, posts: 0 }];
    t.live.extras.memberships.push({ deviceId: MEMBER, audienceId: 'audience-2', operatorId: OPERATOR });
    await t.changed();
    await r.until(() => r.events('me').length === 2);
    assert.equal(r.events('operator').length, 1, 'skipped');
    t.hub.catalogVersions = versions;
    await t.changed('catalog_version');
    await r.until(() => r.events('operator').length === 2);
    assert.deepEqual((r.events('operator') as OperatorEvent[])[1]?.versions, { timetable: 4, places: 0, posts: 0 });
    await r.cancel();
  });

  it('a trip that is over and no longer today\'s is gone with "trip_ended"', async () => {
    const t = await setup();
    const r = await t.open(`me,trip:${TRIP}`);
    await r.until((x) => x.includes('event: trip\n'));
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 2 * 24 * 3600 * 1000));
    await t.changed('route');
    await r.until(() => r.events('gone').length === 1);
    assert.deepEqual(r.events('gone'), [{ topic: `trip:${TRIP}`, reason: 'trip_ended' }]);
    assert.equal(r.events('end').length, 0);
    await r.cancel();
  });

  it('me is not computed for trip instance reloads by id, only for part reloads', async () => {
    const t = await setup();
    const r = await t.open('me');
    await r.until((x) => x.includes('event: me\n'));
    const proto = AccessIndex.prototype;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- restored below, called with its this
    const original = proto.viewerKeys;
    let calls = 0;
    proto.viewerKeys = function (this: AccessIndex, uid: string) { calls++; return original.call(this, uid); };
    try {
      await t.changed(`trip_instance:${TRIP}`);
      await pause(30);
      assert.equal(calls, 0);
      await t.changed('membership');
      await pause(30);
      assert.equal(calls, 1);
    } finally {
      proto.viewerKeys = original;
    }
    assert.equal(r.events('me').length, 1);
    await r.cancel();
  });

  it('staff: counters of the operator\'s trips, positions, shifts and feed for its staff only (server#286, server#44)', async () => {
    const t = await setup({ extras: { staffRoles: [{ operatorId: OPERATOR, userId: EDITOR, role: 'editor' }] } });
    const r = await t.open(`staff:${OPERATOR}`, EDITOR);
    await r.until((x) => x.includes('event: staff\n'));
    const first = r.events('staff')[0] as StaffEvent;
    assert.equal(first.topic, `staff:${OPERATOR}`);
    assert.equal(first.v, 1);
    // The bus drives its trip: positions move (progress and ETAs count as
    // positions), trips and shifts do not.
    const track = new Track(t.s.shape, new Date(t.s.tripStart(TRIP).getTime() - 60_000));
    track.dwell(60).drive(STOP_M[2] - 5, 30);
    await t.s.feed(track.fixes);
    await r.until(() => (r.events('staff').at(-1) as StaffEvent).positions > first.positions);
    await pause(30);
    const driven = r.events('staff').at(-1) as StaffEvent;
    assert.equal(driven.trips, first.trips);
    assert.equal(driven.shifts, first.shifts);
    // A trip change from the database (here a reload of the trips part): trips move.
    await t.changed('trip_instance');
    await r.until(() => (r.events('staff').at(-1) as StaffEvent).trips > driven.trips);
    // Shifts of another operator: nothing; of this one: the shifts counter.
    const before = r.events('staff').length;
    t.hub.shiftsChanged([UNKNOWN_OP]);
    await pause(30);
    assert.equal(r.events('staff').length, before);
    t.hub.shiftsChanged([OPERATOR]);
    await r.until(() => (r.events('staff').at(-1) as StaffEvent).shifts === first.shifts + 1);
    // A build of its published timetable: its counter only, and nothing is loaded again.
    const last = r.events('staff').at(-1) as StaffEvent;
    const loads = t.live.loads;
    t.live.notify(`gtfs_feed:${UNKNOWN_OP}`);
    t.live.notify(`gtfs_feed:${OPERATOR}`);
    await r.until(() => (r.events('staff').at(-1) as StaffEvent).feed === last.feed + 1);
    await pause(30);
    assert.deepEqual(r.events('staff').at(-1), { ...last, feed: last.feed + 1 });
    assert.equal(t.live.loads, loads);
    // A notice, late message or note of its crew: the messages counter only (server#425 to #427).
    t.hub.crewMessagesChanged(UNKNOWN_OP);
    t.hub.crewMessagesChanged(OPERATOR);
    await r.until(() => (r.events('staff').at(-1) as StaffEvent).messages === last.messages + 1);
    await pause(30);
    assert.deepEqual(r.events('staff').at(-1), { ...last, feed: last.feed + 1, messages: last.messages + 1 });
    // The engine's connection was gone: every operator reads again.
    t.hub.allCrewMessagesChanged();
    await r.until(() => (r.events('staff').at(-1) as StaffEvent).messages === last.messages + 2);
    await r.cancel();
  });

  it('staff: a member, a driver, and an unknown operator are answered alike (404)', async () => {
    const t = await setup({ extras: { staffRoles: [{ operatorId: OPERATOR, userId: EDITOR, role: 'editor' }, { operatorId: OPERATOR, userId: OTHER, role: 'driver' }] } });
    assert.equal((await t.get(`/v1/live/stream?topics=staff:${OPERATOR}`, MEMBER)).status, 404);
    assert.equal((await t.get(`/v1/live/stream?topics=staff:${OPERATOR}`, OTHER)).status, 404);
    assert.equal((await t.get(`/v1/live/stream?topics=staff:${UNKNOWN_OP}`, EDITOR)).status, 404);
    const r = await t.open(`me,staff:${OPERATOR}`, MEMBER);
    await r.until((x) => x.includes('event: gone\n'));
    assert.deepEqual(r.events('gone'), [{ topic: `staff:${OPERATOR}`, reason: 'not_found' }]);
    await r.cancel();
  });

  it('shift: its crew gets the shift\'s state when it changes, and gone when it ends; nothing for others (server#286)', async () => {
    const SHIFT = '00000000-0000-4000-8000-00000000051f';
    const open: OpenShift = {
      id: SHIFT, operatorId: OPERATOR, vehicleId: 'v-1', deviceId: null, startedAt: new Date('2026-11-27T06:00:00Z'), plannedEndAt: null,
      crewKey: `${MEMBER}:driver:true`,
    };
    // Not loaded yet (the engine reads a new shift within seconds, and after a restart).
    // The engine replaces its list on every shift reload.
    let shifts: OpenShift[] = [];
    const t = await setup({ shifts: () => shifts, extras: { staffRoles: [{ operatorId: OPERATOR, userId: MEMBER, role: 'driver' }, { operatorId: OPERATOR, userId: OTHER, role: 'driver' }] } });
    const r = await t.open(`me,shift:${SHIFT}`, MEMBER);
    // Another driver of the operator, not on this shift: a stream that says nothing about it.
    const other = await t.open(`me,shift:${SHIFT}`, OTHER);
    await pause(30);
    assert.deepEqual(r.events('gone'), []);
    assert.deepEqual(r.events('shift'), []);
    shifts = [open];
    t.hub.shiftsChanged([OPERATOR]);
    await r.until((x) => x.includes('event: shift\n'));
    const first = r.events('shift')[0] as { topic: string; v: number; state: string };
    assert.equal(first.topic, `shift:${SHIFT}`);
    assert.equal(first.state.length, 16);
    // A second person joins: a new state.
    shifts = [{ ...open, crewKey: `${MEMBER}:driver:true,${OTHER}:guide:false` }];
    t.hub.shiftsChanged([OPERATOR]);
    await r.until(() => r.events('shift').length === 2);
    assert.notEqual((r.events('shift')[1] as { state: string }).state, first.state);
    await other.until(() => other.events('shift').length === 1);
    // Positions of the operator do not wake shift topics.
    t.hub.vehicleUpdated({ vehicleId: 'v-1', operatorId: OPERATOR, tripInstanceId: null, lon: 135, lat: 34.7, speedKmh: 0, heading: null, accuracyM: null, at: new Date() });
    await pause(30);
    assert.equal(r.events('shift').length, 2);
    // A notice or note at its operator does (server#425, #427); at another one not.
    t.hub.crewMessagesChanged(UNKNOWN_OP);
    await pause(30);
    assert.equal(r.events('shift').length, 2);
    t.hub.crewMessagesChanged(OPERATOR);
    await r.until(() => r.events('shift').length === 3);
    assert.notEqual((r.events('shift')[2] as { state: string }).state, (r.events('shift')[1] as { state: string }).state);
    // It ends.
    shifts = [];
    t.hub.shiftsChanged([OPERATOR]);
    await r.until(() => r.events('gone').length === 1);
    assert.deepEqual(r.events('gone'), [{ topic: `shift:${SHIFT}`, reason: 'not_found' }]);
    await r.cancel();
    await other.cancel();
  });

  it('shift: a crew member without a staff role gets nothing (server#286)', async () => {
    const SHIFT = '00000000-0000-4000-8000-00000000052f';
    const shifts: OpenShift[] = [{
      id: SHIFT, operatorId: OPERATOR, vehicleId: 'v-1', deviceId: null, startedAt: new Date('2026-11-27T06:00:00Z'), plannedEndAt: null,
      crewKey: `${MEMBER}:driver:true`,
    }];
    const t = await setup({ shifts: () => shifts });
    const r = await t.open(`me,shift:${SHIFT}`, MEMBER);
    await pause(30);
    assert.deepEqual(r.events('shift'), []);
    assert.deepEqual(r.events('gone'), []);
    await r.cancel();
  });

  it('equal access of two viewers gives different me hashes', async () => {
    const t = await setup({ extras: { memberships: [
      { deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }, { deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR },
    ] } });
    const a = await t.open('me');
    const b = await t.open('me', OTHER);
    await a.until((x) => x.includes('event: me\n'));
    await b.until((x) => x.includes('event: me\n'));
    const [ma] = a.events('me') as MeEvent[];
    const [mb] = b.events('me') as MeEvent[];
    assert.notEqual(ma?.access, mb?.access);
    assert.notEqual(ma?.follows, mb?.follows);
    await a.cancel();
    await b.cancel();
  });

  it('leaves no hub listeners behind: after an abort, after the last topic is gone, after a 429', async () => {
    const t = await setup({ limits: { maxPerUser: 1 } });
    const base = t.hub.listenerCount;
    const a = await t.open(`me,route:${ROUTE}`);
    assert.deepEqual(t.hub.listenerCount, { change: base.change + 1, versions: base.versions + 1, staff: base.staff });
    assert.equal((await t.get(`/v1/live/stream?topics=me`)).status, 429);
    assert.deepEqual(t.hub.listenerCount, { change: base.change + 1, versions: base.versions + 1, staff: base.staff });
    await a.cancel();
    await pause();
    assert.deepEqual(t.hub.listenerCount, base);
    const b = await t.open(`route:${ROUTE}`);
    t.live.extras.memberships = [];
    await t.changed();
    await b.until((x) => x.includes('event: end'));
    await pause();
    assert.deepEqual(t.hub.listenerCount, base);
    assert.equal(t.streams.size, 0);
  });
});
