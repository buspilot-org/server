/**
 * Routes and trips in the public API (server#453), over HTTP: a mixed
 * operator with routes of every visibility, trips for a group, keys for some
 * routes and a key of another operator. Every answer is compared with
 * public-api.openapi.json.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import type { ApiKey, ApiPermission } from '../../src/api/keys.ts';
import { ApiKeys } from '../../src/api/keys.ts';
import { ApiNotices } from '../../src/api/notices.ts';
import type { ApiRoute, ApiTrip } from '../../src/api/trips.ts';
import type { TripRuntime } from '../../src/core/types.ts';
import { mountPublicApi } from '../../src/http/public-api.ts';
import { Directory } from '../../src/live/directory.ts';
import type { LiveInstanceRow, LiveRouteRow, LiveSnapshot, VehicleFix, Visibility } from '../../src/live/types.ts';
import type { ViewContext } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { assertDescribed } from '../openapi.ts';
import { noNotices } from '../notices.ts';

const NOW = new Date('2026-12-25T00:00:00Z'); // 09:00 JST
const uuid = (kind: number, n: number): string => `e4530000-0000-4000-8000-${String(kind).padStart(2, '0')}${String(n).padStart(10, '0')}`;
const min = (n: number): Date => new Date(NOW.getTime() + n * 60_000);

const OP = uuid(1, 1);
const OTHER = uuid(1, 2);
const IMPORTED = uuid(1, 3);
/** Routes of OP; its default is invited_eta. */
const R = { public: uuid(2, 1), map: uuid(2, 2), mapWithoutGroup: uuid(2, 3), eta: uuid(2, 4), byDefault: uuid(2, 5), off: uuid(2, 6) };
/** OTHER's; its default is public. */
const R_OTHER = uuid(2, 7);
const R_IMPORTED = uuid(2, 8);
const NAMES: Record<string, string> = { ...Object.fromEntries(Object.entries(R).map(([k, v]) => [v, k])), [R_OTHER]: 'other', [R_IMPORTED]: 'imported' };
const nr = (routeId: string): number => Number(routeId.slice(-1));
const trip = (routeId: string): string => uuid(3, nr(routeId));
const pattern = (routeId: string): string => uuid(4, nr(routeId));
const bus = (routeId: string): string => uuid(5, nr(routeId));
const stop = (n: number): string => uuid(6, n);
const operatorOf = (routeId: string): string => (routeId === R_OTHER ? OTHER : routeId === R_IMPORTED ? IMPORTED : OP);
const ALL_ROUTES = [...Object.values(R), R_OTHER, R_IMPORTED];
const GROUP_TRIP = uuid(3, 90);

const route = (id: string, visibility: Visibility | null, active = true): LiveRouteRow => ({
  id, operatorId: operatorOf(id), slug: `r${String(nr(id))}`, name: { en: NAMES[id] ?? '' }, shortName: null, color: null, textColor: null, visibility, active,
});

/** A running trip: the bus has left the first stop and is 5 minutes late. */
function instance(routeId: string, over: Partial<LiveInstanceRow> = {}): LiveInstanceRow {
  return {
    id: trip(routeId), operatorId: operatorOf(routeId), kind: 'scheduled', tripId: uuid(7, nr(routeId)), patternId: pattern(routeId), routeId, serviceDate: '2026-12-25', status: 'active',
    vehicleId: bus(routeId), visibleUntil: null, title: null, plannedStart: null, startedAt: NOW, endedAt: null, offRouteSince: null,
    stopEvents: [
      { sequence: 1, state: 'departed', arrivedAt: NOW, departedAt: NOW, passedAt: null, eta: null },
      { sequence: 2, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: min(15) },
    ],
    plannedStops: [], ...over,
  };
}

function snapshot(over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    loadedAt: NOW, catalogVersions: [],
    operators: [
      { id: OP, slug: 'op', name: { en: 'Op' }, timezone: 'Asia/Tokyo', defaultVisibility: 'invited_eta' },
      { id: OTHER, slug: 'other', name: { en: 'Other' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public' },
      { id: IMPORTED, slug: 'imported', name: { en: 'Imported' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public', imported: true },
    ],
    routes: [
      route(R.public, 'public'), route(R.map, 'invited_map'), route(R.mapWithoutGroup, 'invited_map'), route(R.eta, 'invited_eta'),
      route(R.byDefault, null), route(R.off, 'public', false), route(R_OTHER, null), route(R_IMPORTED, 'public'),
    ],
    stops: [OP, OTHER, IMPORTED].flatMap((operatorId, o) => [1, 2].map((n) => ({ id: stop(o * 10 + n), operatorId, slug: `s${String(n)}`, name: { en: `Stop ${String(n)}` }, lon: 135 + n / 100, lat: 34.7 }))),
    patterns: ALL_ROUTES.map((r) => ({ id: pattern(r), operatorId: operatorOf(r), routeId: r })),
    patternStops: ALL_ROUTES.flatMap((r) => [1, 2].map((n) => ({
      patternId: pattern(r), sequence: n, stopId: stop([OP, OTHER, IMPORTED].indexOf(operatorOf(r)) * 10 + n), arrivalOffsetS: (n - 1) * 600, departureOffsetS: (n - 1) * 600,
    }))),
    trips: ALL_ROUTES.map((r) => ({ id: uuid(7, nr(r)), patternId: pattern(r), startTimeS: 9 * 3600, headsign: { en: 'Station' }, vehicleId: bus(r) })),
    instances: [
      ...ALL_ROUTES.map((r) => instance(r)),
      // A tour for one group.
      instance(R.public, {
        id: GROUP_TRIP, kind: 'live', tripId: null, patternId: null, routeId: null, title: { en: 'Away game' },
        plannedStops: [{ sequence: 1, stopId: stop(1), plannedArrival: NOW, plannedDeparture: NOW }],
      }),
    ],
    staffRoles: [], driverVehicles: [], memberships: [],
    audienceRoutes: [
      { audienceId: 'guests', routeId: R.map, canSeeMap: false }, { audienceId: 'staff', routeId: R.map, canSeeMap: true },
      { audienceId: 'guests', routeId: R.mapWithoutGroup, canSeeMap: false },
      // The route's setting counts, not the audience's.
      { audienceId: 'staff', routeId: R.eta, canSeeMap: true }, { audienceId: 'staff', routeId: R.byDefault, canSeeMap: true },
    ],
    tripAudiences: [{ tripInstanceId: GROUP_TRIP, audienceId: 'staff', canSeeMap: true }],
    subscriptions: [], followedStops: [], routeSlugHistory: [], stopSlugHistory: [], readableNames: [], printSheets: [], importedOperatorIds: [], publicCodes: [],
    ...over,
  };
}

interface World { now: Date; fixAt: Date; offRouteSince: Date | null; withheld: boolean; fixTrip: (tripId: string) => string | null; tracked: boolean }

/** The engine follows every running trip, with a position linked to it. */
function context(s: LiveSnapshot, w: World): ViewContext {
  const dir = new Directory(s);
  return {
    dir, now: w.now, staleAfterS: 120,
    runtime: (id) => {
      const i = dir.instances.get(id);
      if (!w.tracked || i?.status !== 'active') return undefined;
      return { progress: { status: 'active', vehicleId: i.vehicleId, startedAt: i.startedAt, endedAt: null, offRouteSince: w.offRouteSince, lastFixAt: w.fixAt, stops: i.stopEvents } } as unknown as TripRuntime;
    },
    fix: (vehicleId): VehicleFix | undefined => {
      const i = s.instances.find((x) => x.vehicleId === vehicleId && x.id !== GROUP_TRIP);
      return i && { vehicleId, operatorId: i.operatorId, tripInstanceId: w.fixTrip(i.id), lon: 135.0123456789, lat: 34.70001, speedKmh: 23.4, heading: 90.4, accuracyM: 7, at: w.fixAt };
    },
    atStartStop: () => undefined, withheld: () => w.withheld,
  };
}

const EVERYTHING: ApiPermission[] = ['trips:read', 'positions:read', 'vehicles:read'];

interface Api {
  get: (path: string, key?: number, headers?: Record<string, string>) => Promise<Response>;
  routes: (key?: number) => Promise<ApiRoute[]>;
  trips: (query?: string, key?: number) => Promise<ApiTrip[]>;
  trip: (id: string, key?: number) => Promise<ApiTrip>;
  world: World;
  set: (s: LiveSnapshot) => void;
  builds: () => number;
}

async function setup(over: Partial<LiveSnapshot> = {}, keyRows: Partial<ApiKey>[] = [{}]): Promise<Api> {
  const text = (n: number): string => `bpk_${String(n).padStart(8, '0')}_${String(n).padStart(48, '0')}`;
  let s = snapshot(over);
  const world: World = { now: NOW, fixAt: NOW, offRouteSince: null, withheld: false, fixTrip: (id) => id, tracked: true };
  const keys = new ApiKeys({
    store: {
      apiKeysInUse: () => Promise.resolve(keyRows.map((k, n) => ({
        id: `key-${String(n)}`, operatorId: OP, hash: createHash('sha256').update(text(n)).digest('hex'),
        permissions: EVERYTHING, allRoutes: true, routeIds: [], expiresAt: null, planAllows: true, ...k,
      }))),
      apiNames: () => Promise.resolve({
        vehicles: new Map(ALL_ROUTES.map((r) => [bus(r), { id: `api-${String(nr(r))}`, name: `Bus ${String(nr(r))}` }])),
        gtfsRoutes: new Map([[R.public, 'R-public']]),
      }),
      addApiKeyRequests: () => Promise.resolve(), listenApiKeys: () => Promise.resolve(() => Promise.resolve()),
    },
    log: silentLogger, now: () => NOW, maxAgeS: 300,
  });
  await keys.reload();
  while (keys.names.vehicles.size === 0) await new Promise((r) => setImmediate(r));
  // `routes`, `trips` and `trip` let a second pass first; `get` does not, for the test of the shared list.
  let ms = NOW.getTime();
  let builds = 0;
  const app = new Hono();
  mountPublicApi(app, {
    host: null, log: silentLogger,
    deps: {
      keys, notices: new ApiNotices({ store: noNotices }), log: silentLogger, clientIpHeader: null, nowMs: () => ms,
      hub: {
        fresh: true,
        context: () => {
          const c = context(s, world);
          const byRoute = c.dir.instancesOfRoute.bind(c.dir);
          c.dir.instancesOfRoute = (id) => { if (id === R.public) builds++; return byRoute(id); };
          return c;
        },
      },
    },
  });
  const get: Api['get'] = async (path, key = 0, headers = {}) =>
    await app.request(`/api/v1${path}`, { headers: { Authorization: `Bearer ${text(key)}`, ...headers } });
  const good = async <T>(described: string, path: string, key: number): Promise<T> => {
    ms += 1000;
    const r = await get(path, key);
    assert.equal(r.status, 200, path);
    return await assertDescribed(described, r) as T;
  };
  return {
    get, world, set: (next) => { s = next; }, builds: () => builds,
    routes: async (key = 0) => (await good<{ routes: ApiRoute[] }>('/routes', '/routes', key)).routes,
    trips: async (query = '', key = 0) => (await good<{ trips: ApiTrip[] }>('/trips', `/trips${query}`, key)).trips,
    trip: (id, key = 0) => good<ApiTrip>('/trips/{id}', `/trips/${id}`, key),
  };
}

const routeNames = (trips: ApiTrip[]): string[] => trips.map((t) => NAMES[t.routeId] ?? t.routeId);

async function notFound(r: Response, path = '/trips/{id}'): Promise<string> {
  assert.equal(r.status, 404);
  return JSON.stringify(await assertDescribed(path, r));
}

describe('public API: routes and trips (server#453)', () => {
  it('routes: the active ones of the operator, with what counts for their riders and the route_id in the GTFS file', async () => {
    const s = await setup();
    assert.deepEqual((await s.routes()).map((r) => [r.name.en, r.visibility, r.gtfsRouteId]), [
      ['public', 'public', 'R-public'], ['map', 'invited_map', null], ['mapWithoutGroup', 'invited_map', null], ['eta', 'invited_eta', null], ['byDefault', 'invited_eta', null],
    ]);
  });

  it('a running trip as described: planned, expected and real times, delay, position, vehicle', async () => {
    const s = await setup();
    const t = await s.trip(trip(R.public));
    assert.deepEqual(t, {
      id: trip(R.public), routeId: R.public, kind: 'scheduled', status: 'active', serviceDate: '2026-12-25', headsign: { en: 'Station' },
      plannedStart: NOW.toISOString(), plannedEnd: min(10).toISOString(), startedAt: NOW.toISOString(), endedAt: null,
      live: true, stale: false, lastSeenAt: NOW.toISOString(), offRoute: false, delaySeconds: 300,
      position: { lat: 34.70001, lon: 135.012346, heading: 90, recordedAt: NOW.toISOString() },
      vehicle: { id: 'api-1', name: 'Bus 1' },
      stops: [
        {
          sequence: 1, id: stop(1), name: { en: 'Stop 1' }, coordinates: { lat: 34.7, lon: 135.01 }, status: 'departed',
          plannedArrival: NOW.toISOString(), plannedDeparture: NOW.toISOString(), expectedArrival: null,
          arrivedAt: NOW.toISOString(), departedAt: NOW.toISOString(), passedAt: null, anyOrder: false,
        },
        {
          sequence: 2, id: stop(2), name: { en: 'Stop 2' }, coordinates: { lat: 34.7, lon: 135.02 }, status: 'upcoming',
          plannedArrival: min(10).toISOString(), plannedDeparture: min(10).toISOString(), expectedArrival: min(15).toISOString(),
          arrivedAt: null, departedAt: null, passedAt: null, anyOrder: false,
        },
      ],
    });
    assert.deepEqual((await s.trips()).find((x) => x.id === t.id), t, 'the same in the list');
  });

  it('positions and coordinates of stops: only with positions:read, on public routes and those with a group that sees the map', async () => {
    const s = await setup({}, [{}, { permissions: ['trips:read', 'vehicles:read'] }, { operatorId: OTHER }]);
    const seen = (trips: ApiTrip[]): unknown[] => trips.map((t) => [NAMES[t.routeId], t.position !== null, t.stops.every((x) => x.coordinates !== null), t.stops.some((x) => x.coordinates !== null)]);
    const none = (name: string): unknown[] => [name, false, false, false];
    assert.deepEqual(seen(await s.trips()), [
      ['public', true, true, true], ['map', true, true, true], none('mapWithoutGroup'), none('eta'), none('byDefault'),
    ]);
    assert.deepEqual(seen(await s.trips('', 1)), Object.keys(R).filter((n) => n !== 'off').map(none), 'without the permission');
    assert.deepEqual(seen(await s.trips('', 2)), [['other', true, true, true]], "no setting: the operator's default, here public");
    // The status and the times are there on every route.
    assert.ok((await s.trips()).every((t) => t.live && t.delaySeconds === 300 && t.stops.length === 2));
  });

  it('an arrival-time-only route: no coordinate anywhere in the answer', async () => {
    const s = await setup();
    const r = await s.get(`/trips?route=${R.eta}`);
    assert.equal(r.status, 200);
    assert.doesNotMatch(await r.text(), /34\.7|135\./);
  });

  it('no position when the trip is over or not started, the bus is off its route, silent, or its position belongs to another trip', async () => {
    const s = await setup();
    const id = trip(R.public);
    const at = async (w: Partial<World>): Promise<ApiTrip> => {
      const before = { ...s.world };
      Object.assign(s.world, w);
      const t = await s.trip(id);
      Object.assign(s.world, before);
      return t;
    };
    assert.notEqual((await at({})).position, null);
    const off = await at({ offRouteSince: NOW });
    assert.deepEqual([off.position, off.offRoute, off.live], [null, true, true]);
    const silent = await at({ fixAt: min(-3) });
    assert.deepEqual([silent.position, silent.stale, silent.live, silent.lastSeenAt, silent.delaySeconds], [null, true, true, min(-3).toISOString(), 300]);
    assert.equal((await at({ fixTrip: () => GROUP_TRIP })).position, null);
    assert.equal((await at({ fixTrip: () => null })).position, null);
    // Two shifts on one bus, or a trip that the engine does not follow: the timetable only.
    for (const w of [{ withheld: true }, { tracked: false }]) {
      const t = await at(w);
      assert.deepEqual([t.status, t.live, t.stale, t.lastSeenAt, t.position, t.delaySeconds, t.stops[1]?.expectedArrival], ['active', false, true, null, null, null, null]);
    }
    for (const status of ['planned', 'completed', 'cancelled'] as const) {
      s.set(snapshot({ instances: [instance(R.public, { status })] }));
      const t = await s.trip(id);
      assert.deepEqual([t.status, t.position, t.live, t.stale, t.lastSeenAt, t.delaySeconds, t.stops[1]?.expectedArrival], [status, null, false, false, null, null, null]);
    }
  });

  it('the vehicle: only with vehicles:read, never with the ID in the database; also the one planned for a trip', async () => {
    const s = await setup({}, [{}, { permissions: ['trips:read', 'positions:read'] }]);
    assert.ok((await s.trips('', 1)).every((t) => t.vehicle === null));
    const text = await (await s.get('/trips')).text();
    assert.ok(text.includes('api-1') && !text.includes(uuid(5, 0).slice(0, 26)), 'no ID of a vehicle row');
    s.set(snapshot({ instances: [instance(R.public, { status: 'planned', vehicleId: null })] }));
    assert.deepEqual((await s.trip(trip(R.public))).vehicle, { id: 'api-1', name: 'Bus 1' });
    s.set(snapshot({ instances: [instance(R.public, { status: 'completed', vehicleId: null })] }));
    assert.equal((await s.trip(trip(R.public))).vehicle, null, 'which bus ran it is not known');
    s.set(snapshot({ instances: [instance(R.public, { vehicleId: uuid(5, 77) })] }));
    assert.equal((await s.trip(trip(R.public))).vehicle, null, 'a vehicle the names do not have yet');
  });

  it('a key for some routes, for none, and of another operator: everything else is 404, with the same answer', async () => {
    const s = await setup({}, [
      { allRoutes: false, routeIds: [R.eta, R.off, R_OTHER, R_IMPORTED] }, { allRoutes: false, routeIds: [] }, { operatorId: OTHER }, { operatorId: IMPORTED }, {},
    ]);
    assert.deepEqual((await s.routes(0)).map((r) => r.id), [R.eta]);
    assert.deepEqual(routeNames(await s.trips('', 0)), ['eta']);
    assert.deepEqual([await s.routes(1), await s.trips('', 1)], [[], []], 'none, never all');
    assert.deepEqual([(await s.routes(2)).map((r) => r.id), routeNames(await s.trips('', 2))], [[R_OTHER], ['other']]);
    assert.deepEqual([await s.routes(3), await s.trips('', 3)], [[], []], 'never an imported timetable');
    const answers = new Set<string>();
    for (const id of [trip(R.public), trip(R_OTHER), trip(R.off), trip(R_IMPORTED), GROUP_TRIP, uuid(3, 99), 'x', '%00', R.eta]) answers.add(await notFound(await s.get(`/trips/${id}`, 0)));
    for (const id of [R.public, R_OTHER, R.off, R_IMPORTED, uuid(2, 99), 'x', '']) answers.add(await notFound(await s.get(`/trips?route=${id}`, 0), '/trips'));
    assert.equal(answers.size, 1);
    await notFound(await s.get(`/trips/${trip(R.public)}`, 2));
    await notFound(await s.get(`/trips/${trip(R_IMPORTED)}`, 3));
    assert.equal((await s.trip(trip(R.public).toUpperCase(), 4)).id, trip(R.public));
  });

  it('trips for a group only are left out; an extra trip on a route as long as its riders see it', async () => {
    const extra = (n: number, over: Partial<LiveInstanceRow>): LiveInstanceRow => instance(R.map, {
      id: uuid(3, 50 + n), kind: 'live', tripId: null, patternId: null, title: { en: 'Extra' }, vehicleId: null, stopEvents: [], status: 'planned', startedAt: null,
      plannedStops: [
        { sequence: 1, stopId: stop(1), plannedArrival: null, plannedDeparture: min(30) },
        { sequence: 2, stopId: stop(2), plannedArrival: min(40), plannedDeparture: null, anyOrder: true },
        { sequence: 3, stopId: stop(1), plannedArrival: min(50), plannedDeparture: null, anyOrder: true },
      ], ...over,
    });
    const s = await setup({
      instances: [
        ...snapshot().instances.filter((i) => i.id === GROUP_TRIP),
        extra(1, {}), extra(2, { visibleUntil: min(1) }), extra(3, { visibleUntil: NOW }), extra(4, { routeId: null }),
      ],
      tripAudiences: [1, 2, 3, 4].map((n) => ({ tripInstanceId: uuid(3, 50 + n), audienceId: 'staff', canSeeMap: true })),
    });
    const trips = await s.trips();
    assert.deepEqual(trips.map((t) => t.id), [uuid(3, 51), uuid(3, 52)]);
    assert.deepEqual([trips[0]?.kind, trips[0]?.headsign, trips[0]?.plannedStart, trips[0]?.plannedEnd, trips[0]?.stops.map((x) => x.anyOrder)],
      ['extra', { en: 'Extra' }, min(30).toISOString(), min(50).toISOString(), [false, true, true]]);
    for (const id of [GROUP_TRIP, uuid(3, 53), uuid(3, 54)]) await notFound(await s.get(`/trips/${id}`));
  });

  it('an extra trip with only departures: they are its planned start and end', async () => {
    const s = await setup({
      instances: [instance(R.public, {
        kind: 'live', tripId: null, patternId: null, stopEvents: [], status: 'planned', startedAt: null,
        plannedStops: [{ sequence: 1, stopId: stop(1), plannedArrival: null, plannedDeparture: min(30) }, { sequence: 2, stopId: stop(2), plannedArrival: null, plannedDeparture: min(40) }],
      })],
    });
    const t = await s.trip(trip(R.public));
    assert.deepEqual([t.plannedStart, t.plannedEnd], [min(30).toISOString(), min(40).toISOString()]);
  });

  it('a loop: the stop it visits twice is there twice, each with its own times', async () => {
    const s = await setup({
      patternStops: [1, 2, 3].map((n) => ({ patternId: pattern(R.public), sequence: n, stopId: stop(n === 2 ? 2 : 1), arrivalOffsetS: (n - 1) * 600, departureOffsetS: (n - 1) * 600 })),
      instances: [instance(R.public)],
    });
    const t = await s.trip(trip(R.public));
    assert.deepEqual(t.stops.map((x) => [x.sequence, x.id, x.status, x.plannedArrival]), [
      [1, stop(1), 'departed', NOW.toISOString()], [2, stop(2), 'upcoming', min(10).toISOString()], [3, stop(1), 'upcoming', min(20).toISOString()],
    ]);
    assert.equal(t.plannedEnd, min(20).toISOString());
  });

  it("a pattern of another route: the trip without that route's stops", async () => {
    const s = await setup({ instances: [instance(R.public, { patternId: pattern(R.eta) })] });
    assert.deepEqual((await s.trip(trip(R.public))).stops, []);
  });

  it("today's trips and yesterday's after midnight; no history, nothing of tomorrow", async () => {
    const days = (over: Partial<LiveInstanceRow>, n: number): LiveInstanceRow => instance(R.public, { id: uuid(3, 60 + n), startedAt: null, stopEvents: [], ...over });
    const s = await setup({
      trips: [{ id: uuid(7, 1), patternId: pattern(R.public), startTimeS: 25 * 3600, headsign: null, vehicleId: null }],
      instances: [
        days({ status: 'planned', serviceDate: '2026-12-24' }, 1), days({ status: 'active', serviceDate: '2026-12-24' }, 2), days({ status: 'cancelled', serviceDate: '2026-12-24' }, 3),
        days({ status: 'completed', serviceDate: '2026-12-24' }, 4), days({ status: 'planned', serviceDate: '2026-12-25' }, 5), days({ status: 'planned', serviceDate: '2026-12-26' }, 6),
      ],
    });
    s.world.now = new Date('2026-12-24T15:30:00Z'); // 00:30 JST on the 25th
    s.world.fixAt = s.world.now;
    assert.deepEqual((await s.trips()).map((t) => t.id), [1, 2, 3, 5].map((n) => uuid(3, 60 + n)));
    await notFound(await s.get(`/trips/${uuid(3, 64)}`));
    await notFound(await s.get(`/trips/${uuid(3, 66)}`));
    s.world.now = NOW;
    assert.deepEqual((await s.trips('?status=planned')).map((t) => t.id), [uuid(3, 65)]);
  });

  it('filters by route and status, and sorts by planned start', async () => {
    const s = await setup({ instances: [instance(R.eta, { status: 'planned' }), instance(R.public), instance(R.map, { status: 'cancelled' })] });
    assert.deepEqual(routeNames(await s.trips()), ['public', 'map', 'eta']);
    assert.deepEqual(routeNames(await s.trips(`?route=${R.map.toUpperCase()}`)), ['map']);
    assert.deepEqual(routeNames(await s.trips('?status=planned')), ['eta']);
    assert.deepEqual(await s.trips(`?status=completed&route=${R.map}`), []);
  });

  it('a pattern taken out of use today: the trip without its stops, as for riders', async () => {
    const s = await setup({
      patterns: snapshot().patterns.map((p) => (p.id === pattern(R.public) ? { ...p, archived: true } : p)),
      instances: [instance(R.public, { status: 'completed', endedAt: NOW })],
    });
    const t = await s.trip(trip(R.public));
    assert.deepEqual([t.status, t.stops], ['completed', []]);
  });

  it('nobody is named: no crew, no rider, no internal address in any answer', async () => {
    const s = await setup({
      staffRoles: [{ operatorId: OP, userId: 'driver-user', role: 'driver' }], driverVehicles: [{ operatorId: OP, userId: 'driver-user', vehicleId: bus(R.public) }],
      memberships: [{ deviceId: 'rider-device', audienceId: 'guests', operatorId: OP }],
    });
    for (const path of ['/routes', '/trips', `/trips/${trip(R.public)}`]) {
      assert.doesNotMatch(await (await s.get(path)).text(), /driver-user|rider-device|guests|staff/);
    }
  });

  it('an ETag: 304 while nothing changed, another one with new data', async () => {
    const s = await setup();
    for (const [described, path] of [['/routes', '/routes'], ['/trips/{id}', `/trips/${trip(R.public)}`], ['/trips', '/trips']] as const) {
      const tag = (await s.get(path)).headers.get('ETag') ?? '';
      const again = await s.get(path, 0, { 'If-None-Match': tag });
      assert.equal(again.status, 304, path);
      await assertDescribed(described, again);
    }
    const tag = (await s.get(`/trips/${trip(R.public)}`)).headers.get('ETag') ?? '';
    s.world.fixAt = new Date(NOW.getTime() - 1000);
    assert.equal((await s.get(`/trips/${trip(R.public)}`, 0, { 'If-None-Match': tag })).status, 200);
  });

  it('a list is worked out once a second, and shared only by keys that may read the same', async () => {
    const s = await setup({}, [{}, {}, { permissions: ['trips:read'] }, { allRoutes: false, routeIds: [R.eta] }, { permissions: ['trips:read', 'vehicles:read'] }]);
    const ask = async (key: number, query = ''): Promise<ApiTrip[]> => (await (await s.get(`/trips${query}`, key)).json() as { trips: ApiTrip[] }).trips;
    const first = await ask(0);
    for (let i = 0; i < 20; i++) assert.deepEqual(await ask(i % 2), first);
    assert.equal(s.builds(), 1);
    assert.ok((await ask(2)).every((t) => t.position === null && t.vehicle === null));
    assert.ok((await ask(4)).every((t) => t.position === null && t.vehicle !== null));
    assert.deepEqual(routeNames(await ask(3)), ['eta']);
    assert.deepEqual(await ask(0, '?status=planned'), []);
    assert.deepEqual(await ask(0), first);
    // Filters are taken from the same list, however many there are.
    const before = s.builds();
    for (const r of [R.public, R.map, R.mapWithoutGroup, R.eta, R.byDefault]) {
      for (const status of ['planned', 'active', 'completed', 'cancelled']) {
        assert.deepEqual(await ask(0, `?route=${r}&status=${status}`), status === 'active' ? first.filter((t) => t.routeId === r) : []);
      }
    }
    assert.equal(s.builds(), before);
    // A second later (each s.trips() waits one) it is worked out again.
    s.world.offRouteSince = NOW;
    assert.ok((await s.trips()).every((t) => t.offRoute && t.position === null));
  });
});
