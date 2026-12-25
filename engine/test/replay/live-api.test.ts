/**
 * Live API over HTTP, fed by replayed positions: polling endpoints, public
 * endpoints, Server-Sent Events, and the vehicle_state throttle.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import { LINK_MISS_LIMIT } from '../../src/http/live.ts';
import { LiveHub, MAX_INSTANCE_IDS, parseLivePayload, type Change } from '../../src/live/hub.ts';
import { ScanCounter, type SheetScanRow } from '../../src/live/scans.ts';
import { defaultStreamLimits, StreamRegistry, type StreamLimits } from '../../src/live/streams.ts';
import type { LiveInstanceRow } from '../../src/live/types.ts';
import type { DayRouteView, RouteView, StopView, TripOnlyView, TripShapeView, TripView } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { OPERATOR, ROUTE, Scenario, Track, VEHICLE } from './harness.ts';
import { AUDIENCE, MemoryLiveStore, OPERATOR_SLUG, ROUTE_SLUG, SseReader, stopId, TokenSigner, type LiveExtras } from './live.ts';
import { STOP_M, germanSchool, loopRoute, normalRun } from './routes.ts';

const DATE = '2026-11-27';
const TRIP = '00000000-0000-4000-8000-0000000007a1';
const MEMBER = '0f000000-0000-4000-8000-00000000000a';
const OTHER = '0f000000-0000-4000-8000-00000000000b';
const TOURIST = '0f000000-0000-4000-8000-00000000000c';
const LIVE_TRIP = '00000000-0000-4000-8000-0000000007b1';
const TOUR_STOP = '00000000-0000-4000-8000-0000000005f1';

interface Setup {
  s: Scenario;
  live: MemoryLiveStore;
  hub: LiveHub;
  signer: TokenSigner;
  streams: StreamRegistry;
  app: ReturnType<typeof createApp>;
  scans: ScanCounter;
  saved: SheetScanRow[];
  get(path: string, uid?: string | null, headers?: Record<string, string>): Promise<Response>;
}

async function setup(opts: {
  extras?: Partial<LiveExtras>; limits?: Partial<StreamLimits>; route?: 'loop'; linesLoaded?: () => boolean; maxAgeS?: number; slowReloadS?: number; clientIpHeader?: string; onTimetableChange?: () => void;
} = {}): Promise<Setup> {
  const trips = [{ id: TRIP, serviceDate: DATE, start: '07:30' }];
  const s = await Scenario.create(opts.route === 'loop' ? loopRoute(trips) : germanSchool(trips));
  const live = new MemoryLiveStore(s, { memberships: [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }], ...opts.extras });
  const hub = new LiveHub({ store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, patternLine: (id) => s.engine.patternLine(id), linesLoaded: opts.linesLoaded ?? (() => s.engine.loaded), staleAfterS: s.thresholds.staleAfterS, debounceMs: 0, minReloadIntervalMs: 0,
    // The replay clock jumps hours ahead of the last load; freshness has its own test.
    maxAgeS: opts.maxAgeS ?? 7 * 24 * 3600,
    ...(opts.slowReloadS === undefined ? {} : { slowReloadS: opts.slowReloadS }),
    ...(opts.onTimetableChange ? { onTimetableChange: opts.onTimetableChange } : {}) });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  await hub.listen();
  const signer = new TokenSigner();
  const streams = new StreamRegistry({ ...defaultStreamLimits, minIntervalMs: 0, ...opts.limits });
  const saved: SheetScanRow[] = [];
  const scans = new ScanCounter({ store: { addSheetScans: (rows) => { saved.push(...rows); return Promise.resolve(); } }, log: silentLogger });
  const app = createApp({ engine: s.engine, log: silentLogger, live: { hub, verifier: signer.verifier(), streams, log: silentLogger, clientIpHeader: opts.clientIpHeader ?? null, scans } });
  const get = (path: string, uid: string | null = MEMBER, headers: Record<string, string> = {}): Promise<Response> =>
    Promise.resolve(app.request(path, { headers: { ...(uid ? { Authorization: `Bearer ${signer.token(uid)}` } : {}), ...headers } }));
  return { s, live, hub, signer, streams, app, scans, saved, get };
}

/** Reload after a database change, as the LISTEN notification does. */
async function changed(t: Setup): Promise<void> {
  t.live.notify();
  await new Promise((r) => setTimeout(r, 5));
  await t.hub.reload();
}

/** The bus drives the first part of the trip: departed stops 1 and 2, on the way to stop 3. */
function firstHalf(s: Scenario): Track {
  const t = new Track(s.shape, new Date(s.tripStart(TRIP).getTime() - 60_000));
  t.dwell(120).drive(STOP_M[2] - 5, 30).dwell(30).drive(1200, 30);
  return t;
}

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

function firstTrip(body: RouteView): TripView {
  const t = body.trips[0];
  assert.ok(t, 'a trip');
  assert.ok(t.stops, 'with its stops (a running trip)');
  return { ...t, stops: t.stops };
}

describe('live API: members polling a route', () => {
  it('arrival-time member: trip status, stop states and ETAs, no position, no stop locations', async () => {
    const t = await setup();
    await t.s.feed(firstHalf(t.s).fixes);
    const res = await t.get(`/v1/live/routes/${ROUTE}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=5');
    assert.match(res.headers.get('vary') ?? '', /Authorization/);
    const body = await json<RouteView>(res);
    assert.equal(body.v, 1);
    assert.equal(body.access, 'eta');
    assert.equal(body.operator.slug, OPERATOR_SLUG);
    assert.equal(body.trips.length, 1);
    const trip = firstTrip(body);
    assert.equal(trip.status, 'active');
    assert.equal(trip.tracked, true);
    assert.equal(trip.vehicle, null, 'no position at arrival-time level');
    assert.deepEqual(trip.stops.map((x) => x.state), ['departed', 'departed', 'upcoming', 'upcoming', 'upcoming']);
    assert.ok(trip.stops[2]?.eta, 'ETA for the next stop');
    assert.equal(trip.stops[0]?.eta, null, 'no ETA for a departed stop');
    assert.ok(trip.stops.every((x) => x.stop?.location === null), 'no stop locations');
    assert.equal(typeof trip.delayS, 'number');
    // No coordinates anywhere in the response.
    assert.doesNotMatch(JSON.stringify(body), /"lon"|"lat"/);
  });

  it('?part=day: every trip without stops, kept 30 s; ?part=live: the trips around now; else 400 (server#311)', async () => {
    const t = await setup();
    await t.s.feed(firstHalf(t.s).fixes);
    const day = await t.get(`/v1/live/routes/${ROUTE}?part=day`);
    assert.equal(day.status, 200);
    assert.equal(day.headers.get('cache-control'), 'private, max-age=30');
    const dayBody = await json<DayRouteView>(day);
    assert.equal(dayBody.part, 'day');
    assert.deepEqual(dayBody.trips.map((x) => x.id), [TRIP]);
    assert.equal('stops' in (dayBody.trips[0] ?? {}), false);
    assert.equal('delayS' in (dayBody.trips[0] ?? {}), false);
    const live = await json<RouteView>(await t.get(`/v1/live/routes/${ROUTE}?part=live`));
    assert.equal(live.part, 'live');
    assert.ok(live.trips[0]?.stops, 'the running trip with its stops');
    for (const q of ['part=x', 'part=', 'part=day&part=live']) {
      const res = await t.get(`/v1/live/routes/${ROUTE}?${q}`);
      assert.equal(res.status, 400, q);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  });

  it('answers 304 to a matching If-None-Match (cheap polling), also a second later', async () => {
    const t = await setup();
    const first = await t.get(`/v1/live/routes/${ROUTE}`);
    const tag = first.headers.get('etag');
    assert.ok(tag);
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 1000)); // generatedAt changes
    const again = await t.get(`/v1/live/routes/${ROUTE}`, MEMBER, { 'If-None-Match': tag });
    assert.equal(again.status, 304);
    assert.equal(again.headers.get('cache-control'), 'private, max-age=5');
  });

  it('map member: the position while the trip is active, on route and fresh; never after', async () => {
    const t = await setup({ extras: { visibility: 'invited_map', audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }] } });
    const fixes = firstHalf(t.s).fixes;
    await t.s.feed(fixes);
    await changed(t); // the trip start notifies (status, vehicle_id)
    let body = await json<RouteView>(await t.get(`/v1/live/routes/${ROUTE}`));
    assert.equal(body.access, 'map');
    const vehicle = body.trips[0]?.vehicle;
    assert.ok(vehicle);
    const last = fixes[fixes.length - 1];
    assert.ok(last);
    const ll = t.s.plane.toLonLat(last.xy);
    assert.ok(Math.abs(vehicle.lon - ll.lon) < 1e-5 && Math.abs(vehicle.lat - ll.lat) < 1e-5);
    assert.equal(vehicle.recordedAt, last.t.toISOString());
    assert.ok(body.trips[0]?.stops?.every((x) => x.stop?.location !== null), 'stop locations at map level');

    // Three minutes without a position: stale, no position, only the time.
    t.s.clock.set(new Date(last.t.getTime() + 180_000));
    body = await json<RouteView>(await t.get(`/v1/live/routes/${ROUTE}`));
    assert.equal(firstTrip(body).stale, true);
    assert.equal(firstTrip(body).vehicle, null);
    assert.equal(firstTrip(body).lastSeenAt, last.t.toISOString());

    // The trip ends: no position, however fresh.
    const rest = new Track(t.s.shape, new Date(last.t.getTime() + 185_000), { startM: 1200 });
    rest.drive(STOP_M[3] - 2, 30).dwell(30).drive(STOP_M[4] - 2, 30).dwell(30).drive(STOP_M[5] - 2, 30).dwell(60).goTo({ x: 800, y: 480 }, 15);
    await t.s.feed(rest.fixes);
    body = await json<RouteView>(await t.get(`/v1/live/routes/${ROUTE}`));
    assert.equal(firstTrip(body).status, 'completed');
    assert.equal(firstTrip(body).vehicle, null);
    assert.equal(firstTrip(body).lastSeenAt, null);
  });

  it("a trip's line (server#263): map level only, cached for 10 min, 304 when unchanged", async () => {
    const t = await setup({ extras: { visibility: 'invited_map', audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }] } });
    const res = await t.get(`/v1/live/trips/${TRIP}/shape`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=600');
    const body = await json<TripShapeView>(res);
    assert.equal(body.tripInstanceId, TRIP);
    assert.ok(body.patternId);
    assert.ok(body.coordinates.every(([lon, lat]) => Math.round(lon * 1e6) / 1e6 === lon && Math.round(lat * 1e6) / 1e6 === lat), 'rounded to 6 decimals');
    assert.equal(body.coordinates.length, t.s.shape.points.length);
    const p0 = t.s.shape.points[0];
    const c0 = body.coordinates[0];
    assert.ok(p0 && c0);
    const first = t.s.plane.toLonLat(p0);
    assert.ok(Math.abs(c0[0] - first.lon) < 1e-5 && Math.abs(c0[1] - first.lat) < 1e-5);
    const tag = res.headers.get('etag');
    assert.ok(tag);
    assert.equal((await t.get(`/v1/live/trips/${TRIP}/shape`, MEMBER, { 'If-None-Match': tag })).status, 304);
    // Others: 404, as for anything not visible.
    assert.equal((await t.get(`/v1/live/trips/${TRIP}/shape`, OTHER)).status, 404);
    assert.equal((await t.get('/v1/live/trips/00000000-0000-4000-8000-0000000007ff/shape')).status, 404);
    const nope = await t.get('/v1/live/trips/nope/shape');
    assert.equal(nope.status, 404);
    assert.equal(nope.headers.get('cache-control'), 'no-store');
  });

  it("a trip's line before the engine's first load: 503, not 404 (no line yet is not no line)", async () => {
    const t = await setup({ linesLoaded: () => false, extras: { visibility: 'invited_map', audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }] } });
    const res = await t.get(`/v1/live/trips/${TRIP}/shape`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
  });

  it("a trip's line: not for a live trip's own audience without the route's map (as the database's shape rule)", async () => {
    const t = await setup({ extras: { visibility: 'invited_map', audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: false }] } });
    assert.equal((await t.get(`/v1/live/trips/${TRIP}/shape`)).status, 404);
  });

  it("a trip's line: not at arrival-time level", async () => {
    const t = await setup();
    assert.equal((await t.get(`/v1/live/trips/${TRIP}/shape`)).status, 404);
  });

  it('off route: no position, the trip says so', async () => {
    const t = await setup({ extras: { visibility: 'invited_map', audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }] } });
    const track = firstHalf(t.s);
    track.goTo({ x: 1200, y: -400 }, 20).dwell(90);
    await t.s.feed(track.fixes);
    const body = await json<RouteView>(await t.get(`/v1/live/routes/${ROUTE}`));
    assert.equal(firstTrip(body).offRoute, true);
    assert.equal(firstTrip(body).vehicle, null);
  });

  it('401 without a valid token; 404 for unknown, invalid and not visible routes alike', async () => {
    const t = await setup();
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`, null)).status, 401);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`, null, { Authorization: 'Bearer nope' })).status, 401);
    const notMember = await t.get(`/v1/live/routes/${ROUTE}`, OTHER);
    const unknown = await t.get('/v1/live/routes/00000000-0000-4000-8000-00000000dead');
    const invalid = await t.get('/v1/live/routes/route-1');
    for (const r of [notMember, unknown, invalid]) {
      assert.equal(r.status, 404);
      assert.deepEqual(await r.json(), { error: 'not found' });
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }
  });

  it('a revoked membership answers 404 after the change notification', async () => {
    const t = await setup();
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 200);
    t.live.extras.memberships = [];
    await changed(t);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 404);
  });

  it('fails closed for members when access data could not be reloaded for too long; public stays up', async () => {
    const t = await setup({
      maxAgeS: 300,
      extras: { visibility: 'public', publicCodes: [{ code: 'k7qp2xz', kind: 'route', operatorId: OPERATOR, targetId: ROUTE, revoked: false }] },
    });
    t.live.failAlways = true;
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 200_000));
    await assert.rejects(t.hub.reload());
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 200, 'within the limit');
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 200_000));
    const res = await t.get(`/v1/live/routes/${ROUTE}`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal((await t.get('/v1/public/routes/c/k7qp2xz', null)).status, 200, 'public data is not member data');
    const health = await json<{ live: { fresh: boolean; ageS: number } }>(await t.app.request('/healthz'));
    assert.equal(health.live.fresh, false);
    assert.equal(health.live.ageS, 400);
    t.live.failAlways = false;
    await t.hub.reload();
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 200, 'back after a good reload');
  });

  it('one part that keeps failing makes the directory stale, even if other parts reload', async () => {
    const t = await setup({ maxAgeS: 300 });
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 400_000));
    // Only memberships reloaded (notifications); the other parts are old.
    await t.hub.reload(['access']);
    assert.equal(t.hub.fresh, false);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 503);
    // A failing part is retried with every later reload, so it cannot be skipped.
    t.live.failPart = 'follows';
    await assert.rejects(t.hub.reload());
    await assert.rejects(t.hub.reload(['access']));
    assert.deepEqual(t.live.partsLoaded.at(-1), ['schedule', 'access', 'trips', 'follows']);
    t.live.failPart = null;
    await t.hub.reload([]);
    assert.equal(t.hub.fresh, true);
  });

  it('the safety net reloads access and follows each time, schedule and trips only when due (server#239)', async () => {
    const t = await setup({ maxAgeS: 300, slowReloadS: 900 });
    const later = (s: number): void => { t.s.clock.set(new Date(t.s.clock.now().getTime() + s * 1000)); };
    t.live.partsLoaded = [];
    later(60);
    await t.hub.periodicReload();
    assert.deepEqual(t.live.partsLoaded.at(-1), ['access', 'follows']);
    // A notification reloaded trips meanwhile: only schedule is due later.
    later(500);
    await t.hub.reload(['trips']);
    later(400);
    await t.hub.periodicReload();
    assert.deepEqual(t.live.partsLoaded.slice(-2), [['access', 'follows', 'schedule'], ['versions']], 'versions in a load of their own');
    later(500);
    await t.hub.periodicReload();
    assert.deepEqual(t.live.partsLoaded.at(-1), ['access', 'follows', 'trips']);
  });

  it('without LISTEN the safety net reloads everything each time (server#239)', async () => {
    const t = await setup({ maxAgeS: 300, slowReloadS: 900 });
    await t.hub.close();
    assert.equal(t.hub.listening, false);
    t.live.partsLoaded = [];
    await t.hub.periodicReload();
    assert.deepEqual(t.live.partsLoaded.slice(-2), [['schedule', 'access', 'trips', 'follows'], ['versions']]);
  });

  it('health reports the age of access and follows, not of the slower parts (server#239)', async () => {
    const t = await setup({ maxAgeS: 300, slowReloadS: 900 });
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 600_000));
    await t.hub.reload(['access']);
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 30_000));
    assert.equal(Math.round(t.hub.ageS ?? -1), 630, 'follows is 630 s old');
    await t.hub.reload(['follows']);
    assert.equal(Math.round(t.hub.ageS ?? -1), 30, 'schedule and trips (630 s) are not counted');
  });

  it('schedule and trips may be older than maxAgeS by slowReloadS; access and follows may not (server#239)', async () => {
    const t = await setup({ maxAgeS: 300, slowReloadS: 900 });
    const later = (s: number): void => { t.s.clock.set(new Date(t.s.clock.now().getTime() + s * 1000)); };
    later(1000);
    await t.hub.reload(['access', 'follows']);
    assert.equal(t.hub.fresh, true, 'schedule and trips 1000 s old, within 300 + 900');
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 200);
    later(250);
    await t.hub.reload(['access', 'follows']);
    assert.equal(t.hub.fresh, false, 'schedule and trips 1250 s old');
    await t.hub.reload(['schedule', 'trips', 'versions']);
    assert.equal(t.hub.fresh, true);
    later(301);
    assert.equal(t.hub.fresh, false, 'access 301 s old');
  });

  it('a notification reloads only the part of its table', async () => {
    const t = await setup();
    t.live.partsLoaded = [];
    t.live.notify('membership');
    t.live.notify('audience_route');
    await new Promise((r) => setTimeout(r, 10));
    t.live.notify('trip_instance_stop');
    await new Promise((r) => setTimeout(r, 10));
    t.live.notify('unknown_table');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(t.live.partsLoaded, [['access'], ['trips'], ['schedule', 'access', 'trips', 'follows'], ['versions']]);
  });

  it('a change to a pattern, its stops, a trip, a route or a stop also reloads the engine, once per burst (server#76)', async () => {
    let calls = 0;
    const t = await setup({ onTimetableChange: () => { calls++; } });
    t.live.notify('membership');
    t.live.notify('trip_instance_stop');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 0, 'not for access or trip instance changes');
    t.live.notify('pattern_stop');
    t.live.notify('trip_pattern');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 1, 'once for an Office save that writes the pattern and its stops');
    for (const table of ['trip', 'route', 'stop']) {
      t.live.notify(table);
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(calls, 4);
  });

  it('a shape edit reloads the engine and no part of the live directory (server#264)', async () => {
    let calls = 0;
    const t = await setup({ onTimetableChange: () => { calls++; } });
    t.live.partsLoaded = [];
    t.live.notify('shape');
    t.live.notify('shape');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 1, 'once per burst (an import writes many)');
    assert.deepEqual(t.live.partsLoaded, [], 'the live directory holds no shapes');
  });

  describe('trip instance changes by id (server#241)', () => {
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 10));
    const extraTrip = (over: Partial<LiveInstanceRow> = {}): LiveInstanceRow => ({
      id: LIVE_TRIP, operatorId: OPERATOR, kind: 'live', tripId: null, patternId: null, routeId: ROUTE, serviceDate: DATE,
      status: 'planned', vehicleId: VEHICLE, visibleUntil: null, title: { en: 'Extra run' }, plannedStart: null, startedAt: null, endedAt: null,
      offRouteSince: null, stopEvents: [], plannedStops: [{ sequence: 1, stopId: stopId(1), plannedArrival: null, plannedDeparture: null }],
      ...over,
    });

    it('parses payloads: table, table:id, malformed ids', () => {
      assert.deepEqual(parseLivePayload('membership'), { table: 'membership', id: null });
      assert.deepEqual(parseLivePayload(`trip_instance:${LIVE_TRIP.toUpperCase()}`), { table: 'trip_instance', id: LIVE_TRIP });
      assert.deepEqual(parseLivePayload('trip_instance:42'), { table: 'trip_instance', id: null });
      assert.deepEqual(parseLivePayload(null), { table: null, id: null });
    });

    it('reloads only the notified instance, merges it and tells the route and the trip', async () => {
      const t = await setup();
      const changes: Change[] = [];
      t.hub.onChange((c) => { changes.push(c); });
      t.live.partsLoaded = [];
      assert.equal((await t.get(`/v1/live/trips/${LIVE_TRIP}`)).status, 404);
      // Saved in Office: the row appears, and its id is notified.
      t.live.extras.instances = [extraTrip()];
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      await settle();
      assert.deepEqual(t.live.partsLoaded, [], 'no part reloaded');
      assert.deepEqual(t.live.instancesLoaded, [[LIVE_TRIP]]);
      assert.deepEqual(changes, [{ all: false, routeIds: [ROUTE], tripIds: [LIVE_TRIP] }]);
      const res = await t.get(`/v1/live/trips/${LIVE_TRIP}`);
      assert.equal(res.status, 200);
      assert.deepEqual((await json<TripOnlyView>(res)).trip.headsign, { en: 'Extra run' });
      const scheduled = (await json<RouteView>(await t.get(`/v1/live/routes/${ROUTE}`))).trips.map((x) => x.id);
      assert.ok(scheduled.includes(TRIP) && scheduled.includes(LIVE_TRIP), 'the other instances are kept');

      // Moved off the route, then deleted (or out of the window): both routes told, then dropped.
      t.live.extras.instances = [extraTrip({ routeId: null, title: { en: 'Tour' } })];
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      await settle();
      assert.deepEqual(changes.at(-1), { all: false, routeIds: [ROUTE], tripIds: [LIVE_TRIP] }, 'the route it left');
      t.live.extras.instances = [];
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      await settle();
      assert.equal((await t.get(`/v1/live/trips/${LIVE_TRIP}`)).status, 404);
      assert.deepEqual(changes.at(-1), { all: false, routeIds: [], tripIds: [LIVE_TRIP] });
      assert.equal(t.hub.metrics.instanceReloads, 3);
      assert.deepEqual(t.live.partsLoaded, []);
    });

    it('collects the ids of a burst into one load', async () => {
      const t = await setup();
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      t.live.notify(`trip_instance:${TRIP}`);
      t.live.notify('membership');
      await settle();
      assert.deepEqual(t.live.partsLoaded.at(-1), ['access']);
      assert.deepEqual(t.live.instancesLoaded, [[LIVE_TRIP, TRIP]]);
    });

    it('reloads the whole trips part for a table payload, a malformed id, too many ids or a reconnect', async () => {
      const t = await setup();
      t.live.partsLoaded = [];
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      t.live.notify('trip_instance');
      await settle();
      t.live.notify('trip_instance:not-a-uuid');
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      await settle();
      for (let n = 0; n <= MAX_INSTANCE_IDS; n++) t.live.notify(`trip_instance:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
      await settle();
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      t.live.notify('trip_instance_stop');
      await settle();
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      t.live.reconnect();
      await settle();
      assert.deepEqual(t.live.partsLoaded, [['trips'], ['trips'], ['trips'], ['trips'], ['schedule', 'access', 'trips', 'follows'], ['versions']]);
      assert.deepEqual(t.live.instancesLoaded, [], 'the whole part has them');
    });

    it('an id notified while the whole trips part loads is loaded after it', async () => {
      const t = await setup();
      t.live.partsLoaded = [];
      const loading = t.hub.reload(['trips']);
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      await loading;
      await settle();
      assert.deepEqual(t.live.partsLoaded, [['trips']]);
      assert.deepEqual(t.live.instancesLoaded, [[LIVE_TRIP]]);
    });

    it('a failed instance load is retried; it does not count as a trips load', async () => {
      const t = await setup({ maxAgeS: 300, slowReloadS: 900 });
      const later = (sec: number): void => { t.s.clock.set(new Date(t.s.clock.now().getTime() + sec * 1000)); };
      t.live.extras.instances = [extraTrip()];
      t.live.failNext = 1;
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      await settle();
      assert.equal(t.hub.metrics.reloadFailures, 1);
      assert.equal(t.hub.context()?.dir.instances.has(LIVE_TRIP), false);
      // The next reload (here the safety net's access and follows) takes it along.
      await t.hub.reload(['access', 'follows']);
      assert.equal(t.hub.context()?.dir.instances.has(LIVE_TRIP), true);
      assert.deepEqual(t.live.instancesLoaded, [[LIVE_TRIP], [LIVE_TRIP]]);
      later(1250);
      t.live.notify(`trip_instance:${LIVE_TRIP}`);
      await settle();
      await t.hub.reload(['access', 'follows']);
      assert.equal(t.hub.fresh, false, 'trips last loaded in full 1250 s ago');
    });
  });

  it('starts without the live API when its snapshot fails, answers 503, and loads it later', async () => {
    const t = await setup();
    const hub = new LiveHub({ store: t.live, clock: t.s.clock, log: silentLogger, trips: () => t.s.engine.trips, staleAfterS: 120 });
    const app = createApp({ engine: t.s.engine, log: silentLogger, live: { hub, verifier: t.signer.verifier(), streams: t.streams, log: silentLogger } });
    t.live.failAlways = true;
    const loading = hub.loadInBackground(5);
    // The engine itself works meanwhile.
    assert.deepEqual(await t.s.feed(firstHalf(t.s).fixes.slice(0, 3)), ['processed', 'processed', 'processed']);
    const before = await app.request(`/v1/live/routes/${ROUTE}`, { headers: { Authorization: `Bearer ${t.signer.token(MEMBER)}` } });
    assert.equal(before.status, 503);
    assert.equal((await app.request('/v1/public/routes/c/k7qp2xz')).status, 503);
    t.live.failAlways = false;
    await loading;
    assert.equal(hub.loaded, true);
    const after = await app.request(`/v1/live/routes/${ROUTE}`, { headers: { Authorization: `Bearer ${t.signer.token(MEMBER)}` } });
    assert.equal(after.status, 200);
  });

  it('keeps answering from memory when a reload fails (Supabase outage)', async () => {
    const t = await setup();
    t.live.failNext = 1;
    await assert.rejects(t.hub.reload());
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 200);
  });
});

describe('live API: public routes and stops by short code', () => {
  const ROUTE_CODE = 'k7qp2xz';
  const STOP_CODE = 'h3m9v0a';
  const codes = {
    visibility: 'public' as const,
    publicCodes: [
      { code: ROUTE_CODE, kind: 'route' as const, operatorId: OPERATOR, targetId: ROUTE, revoked: false },
      { code: STOP_CODE, kind: 'stop' as const, operatorId: OPERATOR, targetId: stopId(3), revoked: false },
      { code: 'r3v0k3d', kind: 'route' as const, operatorId: OPERATOR, targetId: ROUTE, revoked: true },
      { code: 'de1e7ed', kind: 'stop' as const, operatorId: OPERATOR, targetId: null, revoked: false },
    ],
  };

  it('a public route and stop by code: position while active, cacheable at the edge', async () => {
    const t = await setup({ extras: codes });
    await t.s.feed(firstHalf(t.s).fixes);
    await changed(t);
    const res = await t.get(`/v1/public/routes/c/${ROUTE_CODE}`, null);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=5, s-maxage=5');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await json<RouteView>(res);
    assert.equal(body.route.id, ROUTE);
    assert.equal(body.access, 'map');
    assert.ok(body.trips[0]?.vehicle);
    const stop = await t.get(`/v1/public/stops/c/${STOP_CODE.toUpperCase()}`, null);
    assert.equal(stop.status, 200, 'any letter case');
    const sv = await json<StopView>(stop);
    assert.equal(sv.stop.id, stopId(3));
    assert.ok(sv.stop.location);
    assert.equal(sv.arrivals.length, 1);
    assert.ok(sv.arrivals[0]?.eta);
    const again = await t.get(`/v1/public/routes/c/${ROUTE_CODE}`, null, { 'If-None-Match': res.headers.get('etag') ?? '' });
    assert.equal(again.status, 304);
  });

  it('a private or inactive route\'s code is 404, and the operator is not named', async () => {
    for (const extras of [{ ...codes, visibility: 'invited_map' as const }, { ...codes, active: false }]) {
      const t = await setup({ extras });
      for (const path of [`/v1/public/routes/c/${ROUTE_CODE}`, `/v1/public/stops/c/${STOP_CODE}`]) {
        const res = await t.get(path, null);
        assert.equal(res.status, 404, path);
        assert.equal(res.headers.get('cache-control'), 'public, max-age=30, s-maxage=30');
        assert.deepEqual(await res.json(), { error: 'not found' });
      }
    }
  });

  it('a revoked code, a deleted stop\'s code and a code of the other kind are 404 naming the operator; an unknown one is a plain 404', async () => {
    const t = await setup({ extras: codes });
    const operator = { id: OPERATOR, slug: OPERATOR_SLUG, name: { en: 'Demo operator' } };
    for (const path of ['/v1/public/routes/c/r3v0k3d', '/v1/public/stops/c/de1e7ed', `/v1/public/stops/c/${ROUTE_CODE}`, `/v1/public/routes/c/${STOP_CODE}`]) {
      const res = await t.get(path, null);
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { error: 'not found', operator }, path);
    }
    for (const path of ['/v1/public/routes/c/zzzzzzz', '/v1/public/routes/c/k7qp2x', '/v1/public/routes/c/k7qp2xi', '/v1/public/stops/c/k7qp2xzz']) {
      const res = await t.get(path, null);
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { error: 'not found' }, path);
    }
  });

  it('picks up a revoked code on reload', async () => {
    const t = await setup({ extras: codes });
    assert.equal((await t.get(`/v1/public/routes/c/${ROUTE_CODE}`, null)).status, 200);
    t.live.extras.publicCodes = codes.publicCodes.map((c) => (c.code === ROUTE_CODE ? { ...c, revoked: true } : c));
    await changed(t);
    assert.equal((await t.get(`/v1/public/routes/c/${ROUTE_CODE}`, null)).status, 404, 'revoked on reload');
  });
});

describe('live API: readable public links (server#71)', () => {
  const NAME = 'hotel-sakura';
  const links = {
    visibility: 'public' as const,
    publicCodes: [
      { code: 'k7qp2xz', kind: 'route' as const, operatorId: OPERATOR, targetId: ROUTE, revoked: false },
      { code: 'r3v0k3d', kind: 'stop' as const, operatorId: OPERATOR, targetId: stopId(3), revoked: true },
      { code: 'h3m9v0a', kind: 'stop' as const, operatorId: OPERATOR, targetId: stopId(3), revoked: false },
    ],
    readableNames: [{ name: NAME, operatorId: OPERATOR }, { name: 'old-name', operatorId: OPERATOR }],
    routeSlugHistory: [{ operatorId: OPERATOR, slug: 'old-line', routeId: ROUTE }],
    stopSlugHistory: [{ operatorId: OPERATOR, slug: 'old-stop', stopId: stopId(3) }],
  };
  const operator = { id: OPERATOR, slug: OPERATOR_SLUG, name: { en: 'Demo operator' } };

  it('answers the active short code, by current and earlier names and slugs', async () => {
    const t = await setup({ extras: links });
    for (const path of [`routes/${NAME}/${ROUTE_SLUG}`, `routes/old-name/old-line`]) {
      const res = await t.get(`/v1/public/links/${path}`, null);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=30, s-maxage=30');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.deepEqual(await res.json(), { v: 1, kind: 'route', code: 'k7qp2xz' });
    }
    for (const path of [`stops/${NAME}/stop-3`, 'stops/old-name/old-stop']) {
      assert.deepEqual(await (await t.get(`/v1/public/links/${path}`, null)).json(), { v: 1, kind: 'stop', code: 'h3m9v0a' }, path);
    }
  });

  it('the internal operator slug is no link, and the paths by slug are gone', async () => {
    const t = await setup({ extras: links });
    const res = await t.get(`/v1/public/links/routes/${OPERATOR_SLUG}/${ROUTE_SLUG}`, null);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not found' });
    assert.equal((await t.get(`/v1/public/routes/${OPERATOR_SLUG}/${ROUTE_SLUG}`, null)).status, 404);
    assert.equal((await t.get(`/v1/public/stops/${OPERATOR_SLUG}/stop-3`, null)).status, 404);
  });

  it('a private or inactive route answers exactly like a name nobody has', async () => {
    for (const extras of [{ ...links, visibility: 'invited_map' as const }, { ...links, active: false }, { ...links, readableNames: [] }]) {
      const t = await setup({ extras });
      const unknown = await t.get('/v1/public/links/routes/nobody-here/nothing', null);
      const expected = { status: unknown.status, cache: unknown.headers.get('cache-control'), body: await unknown.text() };
      assert.deepEqual(expected, { status: 404, cache: 'public, max-age=30, s-maxage=30', body: '{"error":"not found"}' });
      for (const path of [`routes/${NAME}/${ROUTE_SLUG}`, `routes/${NAME}/old-line`, `stops/${NAME}/stop-3`, `stops/${NAME}/nope`]) {
        const res = await t.get(`/v1/public/links/${path}`, null);
        assert.deepEqual({ status: res.status, cache: res.headers.get('cache-control'), body: await res.text() }, expected, path);
      }
    }
  });

  it('a private or inactive route next to a public one answers like a slug that does not exist, also by an earlier slug', async () => {
    const staff = '20000000-0000-4000-8000-0000000000f1';
    const row = { id: staff, operatorId: OPERATOR, slug: 'staff-line', name: { en: 'Staff line' }, shortName: null, color: null, textColor: null };
    for (const state of [{ visibility: 'invited_map' as const, active: true }, { visibility: 'public' as const, active: false }]) {
      const t = await setup({ extras: { ...links, routes: [{ ...row, ...state }],
        routeSlugHistory: [...links.routeSlugHistory, { operatorId: OPERATOR, slug: 'old-staff', routeId: staff }],
        publicCodes: [...links.publicCodes, { code: 'pr1vate', kind: 'route' as const, operatorId: OPERATOR, targetId: staff, revoked: false }] } });
      const read = async (slug: string) => {
        const res = await t.get(`/v1/public/links/routes/${NAME}/${slug}`, null);
        return { status: res.status, cache: res.headers.get('cache-control'), body: await res.text() };
      };
      const unknown = await read('no-such-line');
      assert.equal(unknown.status, 404);
      assert.deepEqual(await read('staff-line'), unknown);
      assert.deepEqual(await read('old-staff'), unknown);
    }
  });

  it('a stop no public route serves answers like a slug that does not exist', async () => {
    const t = await setup({ extras: { ...links, stops: [{ id: stopId(77), operatorId: OPERATOR, slug: 'staff-home', name: { en: 'Staff home' }, lon: 135, lat: 34 }],
      publicCodes: [...links.publicCodes, { code: 'pr1vate', kind: 'stop' as const, operatorId: OPERATOR, targetId: stopId(77), revoked: false }] } });
    const hidden = await t.get(`/v1/public/links/stops/${NAME}/staff-home`, null);
    const unknown = await t.get(`/v1/public/links/stops/${NAME}/no-such-stop`, null);
    assert.equal(hidden.status, 404);
    assert.equal(unknown.status, 404);
    const body = await hidden.text();
    assert.equal(body, await unknown.text());
    assert.deepEqual(JSON.parse(body), { error: 'not found', operator });
  });

  it('malformed names and slugs, and the other kind, are 404', async () => {
    const t = await setup({ extras: links });
    for (const path of [`routes/Hotel/${ROUTE_SLUG}`, `routes/${NAME}/a--b`, `routes/${NAME}/stop-3`, `stops/${NAME}/${ROUTE_SLUG}`, `routes/${'a'.repeat(64)}/x`]) {
      assert.equal((await t.get(`/v1/public/links/${path}`, null)).status, 404, path);
    }
  });

  it('switching off ends the links on reload; the short code goes on', async () => {
    const t = await setup({ extras: links });
    assert.equal((await t.get(`/v1/public/links/routes/${NAME}/${ROUTE_SLUG}`, null)).status, 200);
    t.live.extras.readableNames = [];
    await changed(t);
    assert.equal((await t.get(`/v1/public/links/routes/${NAME}/${ROUTE_SLUG}`, null)).status, 404);
    assert.equal((await t.get('/v1/public/routes/c/k7qp2xz', null)).status, 200);
  });

  it('bounds wrong addresses per client; then a right one answers 429 too; others and right ones are not counted', async () => {
    const t = await setup({ extras: links, clientIpHeader: 'cf-connecting-ip' });
    const good = `/v1/public/links/routes/${NAME}/${ROUTE_SLUG}`;
    const from = (ip: string, path: string) => t.get(path, null, { 'CF-Connecting-IP': ip });
    for (let i = 0; i < LINK_MISS_LIMIT.burst + 5; i++) assert.equal((await from('192.0.2.1', good)).status, 200);
    for (let i = 0; i < LINK_MISS_LIMIT.burst; i++) assert.equal((await from('192.0.2.1', `/v1/public/links/routes/guess-${String(i)}/x`)).status, 404);
    for (const path of [good, '/v1/public/links/routes/guess-again/x']) {
      const res = await from('192.0.2.1', path);
      assert.equal(res.status, 429, path);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.ok(Number(res.headers.get('retry-after')) >= 1);
    }
    assert.equal((await from('192.0.2.2', good)).status, 200);
    // One IPv6 client usually has a whole /64: its addresses share the limit.
    for (let i = 0; i < LINK_MISS_LIMIT.burst; i++) assert.equal((await from(`2001:db8:0:1::${i.toString(16)}`, '/v1/public/links/routes/guess/x')).status, 404);
    assert.equal((await from('2001:db8:0:1:ffff::1', good)).status, 429);
    assert.equal((await from('2001:db8:0:2::1', good)).status, 200);
    assert.equal((await from('192.0.2.1', '/v1/public/routes/c/k7qp2xz')).status, 200, 'short codes are not limited');
  });
});

describe('live API: scans of printed sheets', () => {
  const sheets = { printSheets: [{ id: 'abcdefgh23', operatorId: OPERATOR }] };
  const post = (t: Setup, body: string, headers: Record<string, string> = { 'Content-Type': 'application/json' }): Promise<Response> =>
    Promise.resolve(t.app.request('/v1/public/scans', { method: 'POST', body, headers }));

  it('counts a known sheet per local day; unknown sheets and junk are ignored; always 204, never cached', async () => {
    const t = await setup({ extras: sheets });
    for (const body of [
      JSON.stringify({ src: 'abcdefgh23' }), JSON.stringify({ src: 'abcdefgh23' }),
      JSON.stringify({ src: 'unknown123' }), JSON.stringify({ src: 'NOT A SHEET' }), 'not json', 'null', JSON.stringify({ src: 5 }),
    ]) {
      const res = await post(t, body);
      assert.equal(res.status, 204, body);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    // sendBeacon sends text/plain: no CORS preflight.
    assert.equal((await post(t, JSON.stringify({ src: 'abcdefgh23' }), { 'Content-Type': 'text/plain' })).status, 204);
    assert.equal(t.scans.pending, 1);
    await t.scans.flush();
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t.s.clock.now());
    assert.deepEqual(t.saved, [{ sheetId: 'abcdefgh23', day, scans: 3 }]);
    assert.equal(t.scans.pending, 0);
  });

  it('ignores large bodies and allows cross-origin posts', async () => {
    const t = await setup({ extras: sheets });
    assert.equal((await post(t, JSON.stringify({ src: 'abcdefgh23', pad: 'x'.repeat(2000) }))).status, 204);
    assert.equal(t.scans.pending, 0);
    const pre = await t.app.request('/v1/public/scans', {
      method: 'OPTIONS', headers: { Origin: 'https://buspilot.org', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    });
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
    assert.match(pre.headers.get('access-control-allow-methods') ?? '', /POST/);
  });

  it('answers 204 before the live data has loaded', async () => {
    const t = await setup({ extras: sheets });
    const app = createApp({ engine: t.s.engine, log: silentLogger, live: { hub: new LiveHub({ store: t.live, clock: t.s.clock, log: silentLogger, trips: () => t.s.engine.trips, staleAfterS: 120 }), verifier: null, streams: t.streams, log: silentLogger, scans: t.scans } });
    assert.equal((await app.request('/v1/public/scans', { method: 'POST', body: JSON.stringify({ src: 'abcdefgh23' }) })).status, 204);
    assert.equal(t.scans.pending, 0);
  });

  it('limits scans per client IP when a trusted proxy sets it', async () => {
    const t = await setup({ extras: sheets, clientIpHeader: 'cf-connecting-ip' });
    for (let i = 0; i < 15; i++) await post(t, JSON.stringify({ src: 'abcdefgh23' }), { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.7' });
    await post(t, JSON.stringify({ src: 'abcdefgh23' }), { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.8' });
    await t.scans.flush();
    assert.equal(t.saved[0]?.scans, 11, '10 from the first IP (burst), 1 from the second');
  });
});

describe('live API: stops and live trips', () => {
  it('a stop served twice by a loop lists both visits', async () => {
    const t = await setup({ route: 'loop' });
    const body = await json<StopView>(await t.get(`/v1/live/stops/${stopId(2)}`));
    assert.deepEqual(body.arrivals.map((a) => a.sequence), [2, 5]);
    assert.equal(body.routes[0]?.id, ROUTE);
    assert.equal(body.stop.location, null);
  });

  it('a live trip with planned stops: its audience sees it, others do not; no position until the engine follows it', async () => {
    const start = new Date('2026-11-27T01:00:00Z');
    const liveTrip: LiveInstanceRow = {
      id: LIVE_TRIP, operatorId: OPERATOR, kind: 'live', tripId: null, patternId: null, routeId: null, serviceDate: DATE,
      status: 'active', vehicleId: VEHICLE, visibleUntil: null, title: { en: 'Kiyomizu tour' }, plannedStart: null, startedAt: start, endedAt: null,
      offRouteSince: null,
      stopEvents: [{ sequence: 1, state: 'departed', arrivedAt: start, departedAt: start, passedAt: null, eta: null }],
      plannedStops: [
        { sequence: 1, stopId: stopId(1), plannedArrival: start, plannedDeparture: start },
        { sequence: 2, stopId: TOUR_STOP, plannedArrival: new Date(start.getTime() + 3600_000), plannedDeparture: new Date(start.getTime() + 7200_000) },
      ],
    };
    const t = await setup({
      extras: {
        instances: [liveTrip],
        stops: [{ id: TOUR_STOP, operatorId: OPERATOR, slug: 'temple', name: { en: 'Temple' }, lon: 135.78, lat: 34.99 }],
        memberships: [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }, { deviceId: TOURIST, audienceId: 'tour', operatorId: OPERATOR }],
        tripAudiences: [{ tripInstanceId: LIVE_TRIP, audienceId: 'tour', canSeeMap: true }],
      },
    });
    t.s.clock.set(new Date(start.getTime() + 600_000));
    const res = await t.get(`/v1/live/trips/${LIVE_TRIP}`, TOURIST);
    assert.equal(res.status, 200);
    const body = await json<TripOnlyView>(res);
    assert.equal(body.route, null);
    assert.equal(body.trip.kind, 'live');
    assert.equal(body.trip.tracked, false);
    assert.equal(body.trip.vehicle, null);
    assert.equal(body.trip.access, 'map');
    assert.deepEqual(body.trip.stops.map((x) => [x.stop?.id, x.state, x.scheduledArrival]), [
      [stopId(1), 'departed', start.toISOString()],
      [TOUR_STOP, 'upcoming', new Date(start.getTime() + 3600_000).toISOString()],
    ]);
    assert.ok(body.trip.stops[1]?.stop?.location, 'map level: planned stop locations');
    assert.equal((await t.get(`/v1/live/trips/${LIVE_TRIP}`, MEMBER)).status, 404);
    const stop = await json<StopView>(await t.get(`/v1/live/stops/${TOUR_STOP}`, TOURIST));
    assert.deepEqual(stop.arrivals.map((a) => [a.tripInstanceId, a.kind]), [[LIVE_TRIP, 'live']]);
    assert.equal((await t.get(`/v1/live/stops/${TOUR_STOP}`, MEMBER)).status, 404);
  });
});

describe('live API: Server-Sent Events', () => {
  it('sends the route at once, then each change; heartbeats in between', async () => {
    const t = await setup({ limits: { heartbeatS: 1 } });
    const res = await t.get(`/v1/live/routes/${ROUTE}/stream`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const r = new SseReader(res);
    await r.until((x) => x.includes('event: route'));
    assert.match(r.text, /^retry: 5000\n\n/);
    assert.equal((r.events('route')[0] as RouteView).trips[0]?.status, 'planned');
    await t.s.feed(firstHalf(t.s).fixes);
    await r.until((x) => (r.events('route').at(-1) as RouteView | undefined)?.trips[0]?.status === 'active' && x.length > 0);
    const states = (r.events('route').at(-1) as RouteView).trips[0]?.stops?.map((x) => x.state);
    assert.deepEqual(states, ['departed', 'departed', 'upcoming', 'upcoming', 'upcoming']);
    const later = r.events('route').slice(1) as (RouteView & { partial?: boolean })[];
    assert.ok(later.length > 0 && later.every((e) => e.partial === true), 'after the first message, only changed trips (server#224)');
    await r.until((x) => x.includes(': ping'), 2500);
    assert.equal(t.streams.size, 1);
    await r.cancel();
    await new Promise((res2) => setTimeout(res2, 20));
    assert.equal(t.streams.size, 0, 'the slot is freed when the client goes away');
  });

  it('limits streams per client IP when a trusted proxy header is configured', async () => {
    const t = await setup({ limits: { maxPerIp: 2 }, clientIpHeader: 'cf-connecting-ip' });
    t.live.extras.memberships.push({ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR }, { deviceId: TOURIST, audienceId: AUDIENCE, operatorId: OPERATOR });
    await changed(t);
    const ip = { 'CF-Connecting-IP': '203.0.113.7' };
    const a = new SseReader(await t.get(`/v1/live/routes/${ROUTE}/stream`, MEMBER, ip));
    const b = new SseReader(await t.get(`/v1/live/routes/${ROUTE}/stream`, OTHER, ip));
    await a.until((x) => x.includes('event: route'));
    await b.until((x) => x.includes('event: route'));
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}/stream`, TOURIST, ip)).status, 429, 'third account, same IP');
    const c = new SseReader(await t.get(`/v1/live/routes/${ROUTE}/stream`, TOURIST, { 'CF-Connecting-IP': '198.51.100.1' }));
    await c.until((x) => x.includes('event: route'));
    for (const r of [a, b, c]) await r.cancel();
    // Without a configured header the header is ignored (it could be forged).
    const u = await setup({ limits: { maxPerIp: 1 } });
    u.live.extras.memberships.push({ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR });
    await changed(u);
    const d = new SseReader(await u.get(`/v1/live/routes/${ROUTE}/stream`, MEMBER, ip));
    const e = new SseReader(await u.get(`/v1/live/routes/${ROUTE}/stream`, OTHER, ip));
    await d.until((x) => x.includes('event: route'));
    await e.until((x) => x.includes('event: route'));
    await d.cancel();
    await e.cancel();
  });

  it('limits streams per user and in total (429)', async () => {
    const t = await setup({ limits: { maxPerUser: 1, maxTotal: 2 } });
    const a = new SseReader(await t.get(`/v1/live/routes/${ROUTE}/stream`));
    await a.until((x) => x.includes('event: route'));
    const second = await t.get(`/v1/live/routes/${ROUTE}/stream`);
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('retry-after'), '20', 'the heartbeat: a dead stream frees its slot by then');
    t.live.extras.memberships.push({ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR }, { deviceId: TOURIST, audienceId: AUDIENCE, operatorId: OPERATOR });
    await changed(t);
    const b = new SseReader(await t.get(`/v1/live/routes/${ROUTE}/stream`, OTHER));
    await b.until((x) => x.includes('event: route'));
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}/stream`, TOURIST)).status, 429, 'total limit');
    await a.cancel();
    await b.cancel();
  });

  it('ends with "not_found" when access is lost, and "shutdown" on shutdown', async () => {
    const t = await setup();
    t.live.extras.memberships.push({ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR });
    await changed(t);
    const a = new SseReader(await t.get(`/v1/live/routes/${ROUTE}/stream`));
    const b = new SseReader(await t.get(`/v1/live/routes/${ROUTE}/stream`, OTHER));
    await a.until((x) => x.includes('event: route'));
    await b.until((x) => x.includes('event: route'));
    t.live.extras.memberships = [{ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR }];
    await changed(t);
    await a.until((x) => x.includes('event: end'));
    assert.deepEqual(a.events('end'), [{ reason: 'not_found' }]);
    await t.streams.closeAll(1000);
    await b.until((x) => x.includes('event: end'));
    assert.deepEqual(b.events('end'), [{ reason: 'shutdown' }]);
    await b.until(() => b.done);
    assert.equal(t.streams.size, 0);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}/stream`, OTHER)).status, 429, 'no new streams while shutting down');
  });

  it('ends with "token_expired" when the access token expires', async () => {
    const t = await setup();
    const token = t.signer.token(MEMBER, { exp: Math.floor(Date.now() / 1000) + 1 });
    const r = new SseReader(await Promise.resolve(t.app.request(`/v1/live/routes/${ROUTE}/stream`, { headers: { Authorization: `Bearer ${token}` } })));
    await r.until((x) => x.includes('event: end'), 4000);
    assert.deepEqual(r.events('end'), [{ reason: 'token_expired' }]);
  });

  it('a client that goes away at once frees its slot and leaves no timers behind', async () => {
    const t = await setup({ limits: { heartbeatS: 1 } });
    for (let i = 0; i < 3; i++) {
      const res = await t.get(`/v1/live/routes/${ROUTE}/stream`);
      await res.body?.cancel();
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(t.streams.size, 0);
    // A leaked heartbeat interval would keep this test file from finishing.
  });

  it('a stream for a route the user may not see is 404, not a stream', async () => {
    const t = await setup();
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}/stream`, OTHER)).status, 404);
    assert.equal(t.streams.size, 0);
  });
});

describe('vehicle_state throttle', () => {
  it('writes vehicle_state about every 30 s, at once on trip start, off route and after a gap', async () => {
    const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
    const track = normalRun(s, TRIP);
    await s.feed(track.fixes);
    const writes = s.store.vehicleStateWrites;
    assert.ok(writes.length < track.fixes.length / 3, `${writes.length} writes for ${track.fixes.length} fixes`);
    // Never more than 30 s plus one fix interval between two writes.
    for (let i = 1; i < writes.length; i++) {
      const gap = ((writes[i]?.getTime() ?? 0) - (writes[i - 1]?.getTime() ?? 0)) / 1000;
      assert.ok(gap <= 35, `gap of ${gap} s`);
    }
    // The last stored state is at most 30 s old: after the trip, inside its window (privacy windows).
    const last = track.fixes[track.fixes.length - 1];
    const stored = s.store.vehicleState.get(VEHICLE);
    assert.ok(last && stored);
    assert.ok((last.t.getTime() - stored.recordedAt.getTime()) / 1000 <= 30);
    assert.equal(stored.phase, 'after_trip');
    assert.equal(stored.tripInstanceId, TRIP);

    // Off route: written at once.
    const s2 = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
    const t2 = new Track(s2.shape, new Date(s2.tripStart(TRIP).getTime() - 60_000));
    t2.dwell(120).drive(600, 30).goTo({ x: 600, y: -400 }, 20).dwell(120);
    let wentOff: { written: boolean } | null = null;
    for (const f of t2.fixes) {
      const before = s2.store.vehicleStateWrites.length;
      const wasOff = s2.store.instance(TRIP).offRouteSince !== null;
      await s2.feed([f]);
      if (!wasOff && s2.store.instance(TRIP).offRouteSince !== null) wentOff = { written: s2.store.vehicleStateWrites.length > before };
    }
    assert.ok(wentOff, 'the bus went off route');
    assert.equal(wentOff.written, true, 'written with the fix that went off route');
  });
});
