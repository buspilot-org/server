/**
 * System check over HTTP (server#31, src/http/staff.ts): who may ask, the
 * position the phone just sent, the trip, and whether riders can see it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import { ACCESS_TTL_MS, DATABASE_TTL_MS } from '../../src/http/staff.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { defaultStreamLimits, StreamRegistry } from '../../src/live/streams.ts';
import { silentLogger } from '../../src/log.ts';
import type { StaffStore, VehicleAccess } from '../../src/store/store.ts';
import { OPERATOR, Scenario, Track, VEHICLE, VEHICLE_2 } from './harness.ts';
import { AUDIENCE, MemoryLiveStore, stopId, TokenSigner, type LiveExtras } from './live.ts';
import { germanSchool } from './routes.ts';

const DATE = '2026-11-27';
const TRIP = '00000000-0000-4000-8000-0000000007a1';
const CREW = '0f000000-0000-4000-8000-0000000000c1';
const EDITOR = '0f000000-0000-4000-8000-0000000000e1';
const STRANGER = '0f000000-0000-4000-8000-0000000000f1';
const RIDER = '0f000000-0000-4000-8000-00000000000a';

class FakeStaffStore implements StaffStore {
  /** Database queries asked for (server#249: answers are kept for a while). */
  queries = 0;
  /** Users whose access was taken away. */
  readonly revoked = new Set<string>();

  vehicleAccess(userId: string, vehicleId: string): Promise<VehicleAccess | null> {
    this.queries++;
    if (vehicleId !== VEHICLE && vehicleId !== VEHICLE_2) return Promise.resolve(null);
    const allowed = (userId === CREW || userId === EDITOR) && !this.revoked.has(userId);
    return Promise.resolve({ operatorId: OPERATOR, openShiftId: null, allowed });
  }

  canEditOperator(userId: string, operatorId: string): Promise<boolean> {
    this.queries++;
    return Promise.resolve(userId === EDITOR && operatorId === OPERATOR && !this.revoked.has(userId));
  }
}

interface CheckBody {
  v: number;
  service: { status: string; positions: string; riderData: string; push: string; database: string };
  shift: null | { id: string };
  shiftFollowed?: boolean;
  vehicle: {
    id: string; followed: boolean;
    position: { status: string; ageS: number | null; from: string | null };
    trip: { status: string; reason: string | null; tripInstanceId?: string; routeName?: unknown; startsAt?: string };
    riders: { status: string; reason: string | null; audiences: number; members: number; followers: number; public: boolean };
  };
}

async function setup(extras: Partial<LiveExtras> = {}, push = true, tripVehicle?: string | null) {
  const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30', ...(tripVehicle === undefined ? {} : { vehicleId: tripVehicle }) }]));
  const live = new MemoryLiveStore(s, extras);
  const hub = new LiveHub({ store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, staleAfterS: s.thresholds.staleAfterS, debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: 7 * 24 * 3600 });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  const signer = new TokenSigner();
  const store = new FakeStaffStore();
  const db = { pings: 0, down: false };
  const app = createApp({
    engine: s.engine, log: silentLogger,
    checkDatabase: () => { db.pings++; return db.down ? Promise.reject(new Error('down')) : Promise.resolve(); },
    live: { hub, verifier: signer.verifier(), streams: new StreamRegistry(defaultStreamLimits), log: silentLogger },
    staff: { store, push: push ? 'available' : 'off', nowMs: () => s.clock.now().getTime() },
  });
  const get = (path: string, uid: string | null, anonymous = false): Promise<Response> =>
    Promise.resolve(app.request(path, { headers: uid ? { Authorization: `Bearer ${signer.token(uid, { is_anonymous: anonymous })}` } : {} }));
  return { s, get, hub, store, db };
}

describe('system check: /v1/staff/vehicles/:id/check', () => {
  it('crew and editors only; anonymous rider accounts and others get 404, no token 401', async () => {
    const { get } = await setup();
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, null)).status, 401);
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, STRANGER)).status, 404);
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW, true)).status, 404);
    assert.equal((await get('/v1/staff/vehicles/unknown/check', EDITOR)).status, 404);
    const res = await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('before the trip: no position yet, the trip is next, riders without an audience cannot see it', async () => {
    const { s, get } = await setup({ audienceRoutes: [] });
    s.clock.set(new Date(s.tripStart(TRIP).getTime() - 3 * 3600_000));
    const body = await (await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).json() as CheckBody;
    assert.equal(body.v, 1);
    assert.deepEqual(body.service, { status: 'ok', positions: 'ok', database: 'ok', riderData: 'fresh', push: 'available' });
    assert.equal(body.vehicle.followed, true);
    assert.deepEqual(body.vehicle.position, { status: 'none', receivedAt: null, fixAt: null, ageS: null, fixAgeS: null, from: null });
    assert.equal(body.vehicle.trip.status, 'later');
    assert.equal(body.vehicle.trip.tripInstanceId, TRIP);
    assert.equal((body.vehicle.trip as { forVehicle?: string }).forVehicle, 'own');
    assert.equal(body.vehicle.trip.startsAt, s.tripStart(TRIP).toISOString());
    assert.ok(body.vehicle.trip.routeName, 'route name from the live directory');
    assert.equal(body.vehicle.riders.status, 'not_visible');
    assert.equal(body.vehicle.riders.reason, 'no_audience');
  });

  it('?shift=: whether the engine takes that shift\'s phone, open or ended (vehicle-app#186)', async () => {
    const { s, get } = await setup();
    const id = '0a000000-0000-4000-8000-0000000000c1';
    const ask = async (q: string): Promise<boolean | undefined> =>
      (await (await get(`/v1/staff/vehicles/${VEHICLE}/check${q}`, CREW)).json() as CheckBody).shiftFollowed;
    assert.equal(await ask(''), undefined);
    assert.equal(await ask(`?shift=${id}`), false);
    const row = { id, operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: 'PHONE-1', startedAt: s.clock.now() };
    s.store.rows.shifts.push({ ...row, plannedEndAt: null, vehicleActive: true });
    await s.engine.reloadShifts();
    assert.equal(await ask(`?shift=${id}`), true);
    s.store.rows.shifts = [];
    s.store.endedShiftRows.push({ ...row, endedAt: s.clock.now() });
    await s.engine.reloadShifts();
    assert.equal(await ask(`?shift=${id}`), true, 'ended: its positions still count');
  });

  it('a test position arrives; with an audience that has members, riders can see the trip', async () => {
    const { s, get } = await setup({
      memberships: [{ deviceId: RIDER, audienceId: AUDIENCE, operatorId: OPERATOR }],
      subscriptions: [{ deviceId: RIDER, stopId: stopId(3), scope: 'stop' as const, routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false }],
    });
    const track = new Track(s.shape, new Date(s.tripStart(TRIP).getTime() - 10 * 60_000)).dwell(10);
    await s.feed(track.fixes);
    const body = await (await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).json() as CheckBody;
    assert.equal(body.vehicle.position.status, 'received');
    assert.equal(body.vehicle.position.from, 'fixed_device');
    assert.equal(body.vehicle.position.ageS, 0);
    assert.equal(body.vehicle.trip.status, 'due');
    assert.deepEqual(body.vehicle.riders, { status: 'visible', reason: null, public: false, audiences: 1, members: 1, followers: 1 });
    // Three minutes later the position is old.
    s.clock.set(new Date(s.clock.now().getTime() + 180_000));
    const later = await (await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).json() as CheckBody;
    assert.equal(later.vehicle.position.status, 'old');
  });

  it('an audience without members: riders cannot see it yet', async () => {
    const { s, get } = await setup();
    s.clock.set(s.tripStart(TRIP));
    const body = await (await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).json() as CheckBody;
    assert.equal(body.vehicle.riders.reason, 'no_members');
  });

  it('a trip any vehicle may run is due for every vehicle without one, marked "any"', async () => {
    const { s, get } = await setup({}, true, null);
    s.clock.set(s.tripStart(TRIP));
    for (const v of [VEHICLE, VEHICLE_2]) {
      const body = await (await get(`/v1/staff/vehicles/${v}/check`, EDITOR)).json() as CheckBody;
      assert.equal(body.vehicle.trip.status, 'due');
      assert.equal((body.vehicle.trip as { forVehicle?: string }).forVehicle, 'any');
    }
  });

  it('push off: Buspilot itself degraded', async () => {
    const { s, get } = await setup({}, false);
    s.clock.set(new Date(s.tripStart(TRIP).getTime()));
    const body = await (await get(`/v1/staff/vehicles/${VEHICLE}/check`, EDITOR)).json() as CheckBody;
    assert.equal(body.service.status, 'degraded');
    assert.equal(body.service.push, 'off');
  });
});

describe('system check: /v1/staff/operators/:id/status', () => {
  it('owners and editors only; every vehicle of the operator', async () => {
    const { s, get } = await setup();
    assert.equal((await get(`/v1/staff/operators/${OPERATOR}/status`, CREW)).status, 404);
    const track = new Track(s.shape, new Date(s.tripStart(TRIP).getTime() - 120_000)).dwell(10);
    await s.feed(track.fixes);
    const res = await get(`/v1/staff/operators/${OPERATOR}/status`, EDITOR);
    assert.equal(res.status, 200);
    const body = await res.json() as { vehicles: (CheckBody['vehicle'] & { shiftId: string | null })[] };
    const ids = body.vehicles.map((v) => v.id).sort();
    assert.deepEqual(ids, [VEHICLE, VEHICLE_2].sort());
    const v1 = body.vehicles.find((v) => v.id === VEHICLE);
    assert.ok(v1);
    assert.equal(v1.position.status, 'received');
    assert.equal(v1.position.from, 'fixed_device');
    assert.equal(v1.shiftId, null);
    assert.equal(v1.trip.status, 'due');
  });
});

describe('system check: database round trips (server#249)', () => {
  const later = (s: Scenario, ms: number): void => { s.clock.set(new Date(s.clock.now().getTime() + ms)); };

  it('keeps access answers and the database check for a while', async () => {
    const { s, get, store, db } = await setup();
    for (let n = 0; n < 4; n++) {
      assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).status, 200);
      later(s, 1000);
    }
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, STRANGER)).status, 404);
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, STRANGER)).status, 404);
    assert.equal(store.queries, 2, 'once per user and vehicle');
    assert.equal(db.pings, 1, 'one database check');

    later(s, ACCESS_TTL_MS);
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).status, 200);
    assert.equal(store.queries, 3, 'asked again after ACCESS_TTL_MS');
    assert.equal(db.pings, 2, 'checked again after DATABASE_TTL_MS');
  });

  it('a database that does not answer is reported until it is checked again', async () => {
    const { s, get, db } = await setup();
    db.down = true;
    const down = await (await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).json() as CheckBody;
    assert.equal(down.service.database, 'unreachable');
    db.down = false;
    later(s, DATABASE_TTL_MS);
    const up = await (await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).json() as CheckBody;
    assert.equal(up.service.database, 'ok');
  });

  it('asks again as soon as shifts or the access data are reloaded: a revoked user is refused', async () => {
    const { s, get, hub, store } = await setup();
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).status, 200);
    assert.equal((await get(`/v1/staff/operators/${OPERATOR}/status`, EDITOR)).status, 200);

    // A staff role change notifies buspilot_live: the live API reloads its access data.
    store.revoked.add(EDITOR);
    assert.equal((await get(`/v1/staff/operators/${OPERATOR}/status`, EDITOR)).status, 200, 'kept until a reload');
    await hub.reload(['access']);
    assert.equal((await get(`/v1/staff/operators/${OPERATOR}/status`, EDITOR)).status, 404);

    // A crew change notifies buspilot_shift: the engine reloads its shifts.
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).status, 200, 'asked again after the access reload');
    store.revoked.add(CREW);
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).status, 200, 'kept until a reload');
    await s.engine.reloadShifts();
    assert.equal((await get(`/v1/staff/vehicles/${VEHICLE}/check`, CREW)).status, 404);
  });
});
