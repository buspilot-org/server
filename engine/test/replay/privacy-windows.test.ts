/**
 * Privacy windows (buspilot-org/server#17): a vehicle's position is stored
 * and shown only inside a trip window; before departure only "the bus is at
 * <first stop>"; outside every window only when the vehicle was last seen.
 * Replayed end to end: vehicle_state (in-memory store with the database's
 * checks) and live API responses in each phase.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serviceTime } from '../../src/core/time.ts';
import type { VehicleStateWrite } from '../../src/core/types.ts';
import type { XY } from '../../src/geo/plane.ts';
import { createApp } from '../../src/http/app.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { defaultStreamLimits, StreamRegistry } from '../../src/live/streams.ts';
import type { RouteView, StopView, TripView } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { DEVICE_2, OPERATOR, ROUTE, Scenario, TZ, Track, VEHICLE, VEHICLE_2 } from './harness.ts';
import { AUDIENCE, MemoryLiveStore, stopId, TokenSigner } from './live.ts';
import { STOP_M, germanSchool } from './routes.ts';

const DATE = '2026-11-27';
const TRIP = '00000000-0000-4000-8000-0000000007c1';
const ETA_MEMBER = '0f000000-0000-4000-8000-0000000000e1';
const MAP_MEMBER = '0f000000-0000-4000-8000-0000000000e2';
const MAP_AUDIENCE = 'audience-map';
const local = (hhmm: string, s = 0): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return serviceTime(DATE, (h ?? 0) * 3600 + (m ?? 0) * 60 + s, TZ);
};
const DEPOT: XY = { x: 0, y: -300 };
const NEAR_FIRST_STOP: XY = { x: 20, y: 30 };

interface Setup {
  s: Scenario;
  hub: LiveHub;
  get<T>(path: string, uid: string): Promise<T>;
}

/** Trip 07:30–07:45 on the German School route (window 07:15–08:15), with the live API. */
async function setup(): Promise<Setup> {
  const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
  // invited_map: map-level members see the bus; arrival-only members never do.
  const live = new MemoryLiveStore(s, {
    visibility: 'invited_map',
    memberships: [{ deviceId: ETA_MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }, { deviceId: MAP_MEMBER, audienceId: MAP_AUDIENCE, operatorId: OPERATOR }],
    audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: false }, { audienceId: MAP_AUDIENCE, routeId: ROUTE, canSeeMap: true }],
  });
  const hub = new LiveHub({
    store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, atStartStop: (id) => s.engine.atStartStop(id),
    staleAfterS: s.thresholds.staleAfterS, debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: 7 * 24 * 3600,
  });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  const signer = new TokenSigner();
  const app = createApp({
    engine: s.engine, log: silentLogger,
    live: { hub, verifier: signer.verifier(), streams: new StreamRegistry({ ...defaultStreamLimits, minIntervalMs: 0 }), log: silentLogger, clientIpHeader: null },
  });
  return {
    s,
    hub,
    async get<T>(path: string, uid: string): Promise<T> {
      const res = await app.request(path, { headers: { Authorization: `Bearer ${signer.token(uid)}` } });
      assert.equal(res.status, 200, path);
      return (await res.json()) as T;
    },
  };
}

async function at(s: Scenario, t: Date, xy: XY, speedKmh = 0): Promise<void> {
  const [outcome] = await s.feed([{ t, xy, speedKmh }]);
  assert.equal(outcome, 'processed');
}

function stored(s: Scenario): VehicleStateWrite {
  const vs = s.store.vehicleState.get(VEHICLE);
  assert.ok(vs, 'vehicle_state written');
  return vs;
}

async function tripOf(t: Setup, uid: string): Promise<TripView> {
  const body = await t.get<RouteView>(`/v1/live/routes/${ROUTE}`, uid);
  const trip = body.trips.find((x) => x.id === TRIP);
  assert.ok(trip, 'the trip is listed');
  assert.ok(trip.stops, 'with its stops');
  return { ...trip, stops: trip.stops };
}

/** The run from the first stop to the last, then away from the last stop. */
function run(s: Scenario, from: Date): Track {
  const t = new Track(s.shape, from);
  t.dwell(30);
  t.drive(STOP_M[2] - 5, 30).dwell(30);
  t.drive(STOP_M[3] - 2, 30).dwell(30);
  t.drive(STOP_M[4] - 2, 30).dwell(30);
  t.drive(STOP_M[5] - 2, 30).dwell(60);
  t.goTo({ x: 800, y: 480 }, 15);
  return t;
}

/** The trip the system check names, which the crew app follows. */
function checked(s: Scenario): string | null {
  const vehicle = s.engine.vehiclesOf(OPERATOR).find((v) => v.id === VEHICLE);
  assert.ok(vehicle);
  const r = s.engine.vehicleCheck(vehicle, null);
  return r && 'trip' in r.trip ? r.trip.trip.instance.id : null;
}

describe('a trip nobody drove (server#533)', () => {
  it('does not hide the next one: the trip shown before departure is the one that starts', async () => {
    const [missed, next] = ['00000000-0000-4000-8000-0000000007d1', '00000000-0000-4000-8000-0000000007d2'];
    const s = await Scenario.create(germanSchool([
      { id: missed, serviceDate: DATE, start: '07:30' }, // due until 08:15
      { id: next, serviceDate: DATE, start: '08:00' },
    ]));
    // What the crew app follows (the system check) and what is stored.
    const shown = (phase: string, id: string, message: string): void => {
      assert.equal(stored(s).phase, phase, message);
      assert.equal(stored(s).tripInstanceId, id, message);
      assert.equal(checked(s), id, `${message} (check)`);
    };
    await at(s, local('07:44'), DEPOT, 20);
    shown('before_start', missed, 'late for the first trip');
    await at(s, local('07:46'), DEPOT, 20);
    shown('before_start', next, 'nearer to the next one');
    await at(s, local('08:02'), NEAR_FIRST_STOP);
    shown('at_start_stop', next, 'at the first stop');
    const t = new Track(s.shape, local('08:03'));
    t.dwell(30);
    t.drive(STOP_M[2] - 5, 30);
    await s.feed(t.fixes);
    shown('on_trip', next, 'and that one starts');
  });

  it('a bus that waits at the first stop meanwhile moves on to the next trip and stays "there since" its arrival', async () => {
    const [missed, next] = ['00000000-0000-4000-8000-0000000007d1', '00000000-0000-4000-8000-0000000007d2'];
    const s = await Scenario.create(germanSchool([
      { id: missed, serviceDate: DATE, start: '07:30' },
      { id: next, serviceDate: DATE, start: '08:00' },
    ]));
    await at(s, local('07:44'), NEAR_FIRST_STOP);
    assert.ok(s.engine.atStartStop(missed));
    // 90 m away: outside the 75 m, inside the margin for leaving.
    await at(s, local('07:46'), { x: 0, y: 90 });
    assert.equal(s.engine.atStartStop(missed), undefined);
    assert.equal(s.engine.atStartStop(next)?.since.getTime(), local('07:44').getTime());
    assert.equal(checked(s), next);
  });

  it('a phone that paused at the first stop does not keep the crew app on the missed trip', async () => {
    const [missed, next] = ['00000000-0000-4000-8000-0000000007d1', '00000000-0000-4000-8000-0000000007d2'];
    const s = await Scenario.create(germanSchool([
      { id: missed, serviceDate: DATE, start: '07:30' },
      { id: next, serviceDate: DATE, start: '08:00' },
    ]));
    for (const m of ['07:38', '07:40', '07:43']) await at(s, local(m), NEAR_FIRST_STOP);
    assert.equal(checked(s), missed);
    await s.tickAt(local('07:50')); // no position since: the bus still counts as waiting there
    assert.ok(s.engine.atStartStop(missed));
    assert.equal(checked(s), next);
  });

  it('out and back: the crew app keeps the trip from the stop where the late bus waits', async () => {
    const [out, back] = ['00000000-0000-4000-8000-0000000007d1', '00000000-0000-4000-8000-0000000007d2'];
    const s = await Scenario.create(germanSchool([
      { id: out, serviceDate: DATE, start: '07:30' },
      { id: back, serviceDate: DATE, start: '07:40' },
    ]));
    // The way back: the same line from its other end.
    const { shapes, patterns, patternStops, instances } = s.store.rows;
    const [shape, pattern] = [shapes[0], patterns[0]];
    assert.ok(shape && pattern);
    const last = Math.max(...patternStops.map((p) => p.sequence));
    s.store.rows.shapes = [...shapes, { ...shape, id: 'shape-back', coordinates: [...shape.coordinates].reverse() }];
    s.store.rows.patterns = [...patterns, { ...pattern, id: 'pattern-back', shapeId: 'shape-back' }];
    s.store.rows.patternStops = [...patternStops, ...patternStops.map((p) => ({
      ...p, patternId: 'pattern-back', sequence: last + 1 - p.sequence, distAlongShape: null,
      arrivalOffsetS: (last - p.sequence) * 120, departureOffsetS: (last - p.sequence) * 120,
    }))];
    s.store.rows.instances = instances.map((i) => (i.id === back ? { ...i, patternId: 'pattern-back' } : i));
    await s.restart();

    await at(s, local('07:36'), DEPOT);
    assert.equal(checked(s), back, 'elsewhere: the nearest start');
    await at(s, local('07:37'), NEAR_FIRST_STOP);
    assert.equal(stored(s).tripInstanceId, out);
    assert.equal(checked(s), out);
  });
});

describe('privacy windows: a scheduled trip, phase by phase', () => {
  it('stores and shows the position only on the trip and until its window closes; before departure only the first stop', async () => {
    const t = await setup();
    const s = t.s;

    // 1. Before the window (opens 07:15): off duty, last seen only.
    await at(s, local('06:50'), DEPOT, 20);
    let vs = stored(s);
    assert.equal(vs.phase, 'off_duty');
    assert.equal(vs.position, null);
    assert.equal(vs.tripInstanceId, null);
    assert.equal(vs.recordedAt.getTime(), local('06:50').getTime());
    let trip = await tripOf(t, MAP_MEMBER);
    assert.equal(trip.status, 'planned');
    assert.equal(trip.vehicle, null);
    assert.equal(trip.atStartStop, null);

    // 2. Inside the window, before departure, not at the first stop (300 m away).
    await at(s, local('07:20'), DEPOT);
    vs = stored(s);
    assert.equal(vs.phase, 'before_start');
    assert.equal(vs.tripInstanceId, TRIP, 'its own due trip');
    assert.equal(vs.position, null);
    assert.equal((await tripOf(t, MAP_MEMBER)).atStartStop, null);

    // 3. At the first stop before departure: the stop, never coordinates.
    await at(s, local('07:24'), NEAR_FIRST_STOP);
    await at(s, local('07:24', 30), NEAR_FIRST_STOP);
    vs = stored(s);
    assert.equal(vs.phase, 'at_start_stop');
    assert.equal(vs.tripInstanceId, TRIP);
    assert.equal(vs.atStopSequence, 1);
    assert.equal(vs.position, null);
    for (const uid of [ETA_MEMBER, MAP_MEMBER]) {
      trip = await tripOf(t, uid);
      assert.equal(trip.status, 'planned');
      assert.deepEqual(trip.atStartStop, { sequence: 1, since: local('07:24').toISOString() }, 'since the first fix there');
      assert.equal(trip.vehicle, null, 'no coordinates before departure');
    }
    const stop = await t.get<StopView>(`/v1/live/stops/${stopId(1)}`, ETA_MEMBER);
    assert.deepEqual(stop.arrivals.map((a) => [a.tripInstanceId, a.sequence, a.atStartStop]), [[TRIP, 1, true]]);
    const stop2 = await t.get<StopView>(`/v1/live/stops/${stopId(2)}`, ETA_MEMBER);
    assert.equal(stop2.arrivals[0]?.atStartStop, false);

    // 4. On the trip: coordinates as before (map level only).
    const track = run(s, local('07:29'));
    const startIdx = track.fixes.findIndex((f) => f.xy.x > 100);
    await s.feed(track.fixes.slice(0, startIdx + 3));
    assert.equal(s.store.instance(TRIP).status, 'active');
    await t.hub.reload(); // As after the trip_instance NOTIFY: the live API checks the database's vehicle.
    vs = stored(s);
    assert.equal(vs.phase, 'on_trip');
    assert.equal(vs.tripInstanceId, TRIP);
    assert.ok(vs.position, 'coordinates on the trip');
    trip = await tripOf(t, MAP_MEMBER);
    assert.equal(trip.status, 'active');
    assert.ok(trip.vehicle, 'map level sees the bus');
    assert.equal(trip.atStartStop, null);
    assert.equal((await tripOf(t, ETA_MEMBER)).vehicle, null, 'arrival-only riders never see coordinates');

    // 5. After the end, inside the window (end + 30 min, at most to 08:15): office keeps coordinates; riders none.
    await s.feed(track.fixes.slice(startIdx + 3));
    assert.equal(s.store.instance(TRIP).status, 'completed');
    const endedAt = s.store.instance(TRIP).endedAt;
    assert.ok(endedAt);
    await at(s, new Date(endedAt.getTime() + 25 * 60_000), { x: 800, y: 600 }, 20);
    vs = stored(s);
    assert.equal(vs.phase, 'after_trip');
    assert.equal(vs.tripInstanceId, TRIP);
    assert.ok(vs.position);
    assert.equal(vs.lastTripEndedAt?.getTime(), endedAt.getTime());
    trip = await tripOf(t, MAP_MEMBER);
    assert.equal(trip.status, 'completed');
    assert.equal(trip.vehicle, null);

    // 6. After the window closed (08:15): off duty again, coordinates cleared.
    await at(s, local('08:20'), { x: 900, y: 900 }, 20);
    vs = stored(s);
    assert.equal(vs.phase, 'off_duty');
    assert.equal(vs.position, null);
    assert.equal(vs.tripInstanceId, null);
    assert.equal(vs.lastTripEndedAt?.getTime(), endedAt.getTime(), '"off duty · last trip ended HH:MM"');
    trip = await tripOf(t, MAP_MEMBER);
    assert.equal(trip.vehicle, null);
    assert.equal(trip.atStartStop, null);
  });

  it('off duty: written at most every 5 minutes (last seen), never with coordinates', async () => {
    const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
    const t = new Track(s.shape, local('10:00'), { startXY: DEPOT, intervalS: 10 });
    t.goTo({ x: 3000, y: -300 }, 30).dwell(600);
    await s.feed(t.fixes);
    const writes = s.store.vehicleStateWrites;
    assert.ok(writes.length <= Math.ceil((t.fixes.length * 10) / 300) + 1, `${writes.length} writes`);
    assert.equal(stored(s).phase, 'off_duty');
    assert.equal(stored(s).position, null);
    assert.equal(s.engine.trips.get(TRIP)?.progress.status, 'planned');
  });

  it('a tick clears the coordinates once the window closes without a new position', async () => {
    const t = await setup();
    const s = t.s;
    const track = run(s, local('07:29'));
    await s.feed(track.fixes);
    assert.equal(s.store.instance(TRIP).status, 'completed');
    const before = stored(s);
    assert.equal(before.phase, 'after_trip');
    assert.ok(before.position);
    await s.tickAt(local('08:00'));
    assert.equal(stored(s).phase, 'after_trip', 'window still open');
    await s.tickAt(local('08:16'));
    const vs = stored(s);
    assert.equal(vs.phase, 'off_duty');
    assert.equal(vs.position, null);
    assert.equal(vs.tripInstanceId, null);
    assert.equal(vs.recordedAt.getTime(), before.recordedAt.getTime(), 'last seen stays');
    assert.deepEqual(s.store.offDutyClears, [VEHICLE]);
    await s.tickAt(local('08:20'));
    assert.deepEqual(s.store.offDutyClears, [VEHICLE], 'cleared once');
  });

  it('a tick completes a trip whose phone stopped sending and clears its coordinates', async () => {
    const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
    const track = run(s, local('07:29'));
    await s.feed(track.fixes.slice(0, 40)); // Mid-trip, then nothing.
    assert.equal(stored(s).phase, 'on_trip');
    await s.tickAt(local('08:16'));
    assert.equal(s.store.instance(TRIP).status, 'completed');
    assert.equal(stored(s).phase, 'off_duty');
    assert.equal(stored(s).position, null);
  });

  it('"at the first stop" goes once the bus leaves the stop, or is silent after passing it', async () => {
    const t = await setup();
    const s = t.s;
    await at(s, local('07:20'), NEAR_FIRST_STOP);
    assert.ok(s.engine.atStartStop(TRIP));
    // Within the exit margin (atStartStopM + 25 m): still there (GPS jitter at the edge).
    await at(s, local('07:20', 30), { x: -(s.thresholds.atStartStopM + 15), y: 0 });
    assert.ok(s.engine.atStartStop(TRIP));
    assert.equal(s.engine.atStartStop(TRIP)?.since.getTime(), local('07:20').getTime(), 'since kept');
    // Leaves the stop area (150 m away, not along the route): before_start.
    await at(s, local('07:21'), { x: -150, y: 0 }, 10);
    assert.equal(s.engine.atStartStop(TRIP), undefined);
    assert.equal(stored(s).phase, 'before_start');
    // Back, but not standing (driving past), then silent for longer than staleAfterS.
    await at(s, local('07:22'), NEAR_FIRST_STOP, 30);
    assert.deepEqual((await tripOf(t, ETA_MEMBER)).atStartStop?.sequence, 1);
    await s.tickAt(local('07:25'));
    assert.equal(s.engine.atStartStop(TRIP), undefined);
    assert.equal((await tripOf(t, ETA_MEMBER)).atStartStop, null);
    assert.equal(stored(s).phase, 'at_start_stop', 'vehicle_state keeps the last state inside the window (no coordinates)');
    assert.equal(stored(s).position, null);
  });

  it('the radius is atStartStopM from the first stop (straight line)', async () => {
    const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
    await at(s, local('07:20'), { x: 0, y: -(s.thresholds.atStartStopM + 5) });
    assert.equal(stored(s).phase, 'before_start');
    await at(s, local('07:21'), { x: 0, y: -(s.thresholds.atStartStopM - 5) });
    assert.equal(stored(s).phase, 'at_start_stop');
  });

  it('a trip any vehicle may run: the bus at its first stop is shown, not linked before_start elsewhere', async () => {
    const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30', vehicleId: null }]));
    await at(s, local('07:20'), DEPOT);
    assert.equal(stored(s).phase, 'before_start');
    assert.equal(stored(s).tripInstanceId, null, 'not this vehicle\'s own trip');
    await at(s, local('07:21'), NEAR_FIRST_STOP);
    assert.equal(stored(s).phase, 'at_start_stop');
    assert.equal(stored(s).tripInstanceId, TRIP);
    assert.equal(s.engine.atStartStop(TRIP)?.vehicleId, VEHICLE);
  });

  it('after a restart, a vehicle_state with coordinates whose window closed meanwhile is cleared by the next tick', async () => {
    const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
    await s.feed(run(s, local('07:29')).fixes);
    assert.equal(stored(s).phase, 'after_trip');
    s.clock.set(local('09:00'));
    await s.restart();
    await s.tickAt(local('09:00'));
    assert.equal(stored(s).phase, 'off_duty');
    assert.equal(stored(s).position, null);
  });
});

describe('privacy windows: review findings', () => {
  const TRIP_B = '00000000-0000-4000-8000-0000000007c2';

  it('a tick clears coordinates after a trip although another trip of the operator (any vehicle) is due', async () => {
    const s = await Scenario.create(germanSchool([
      { id: TRIP, serviceDate: DATE, start: '07:30' },
      { id: TRIP_B, serviceDate: DATE, start: '08:30', vehicleId: null }, // window 08:15–09:15
    ]));
    await s.feed(run(s, local('07:29')).fixes);
    assert.equal(stored(s).phase, 'after_trip');
    const endedAt = s.store.instance(TRIP).endedAt;
    assert.ok(endedAt);
    await s.tickAt(new Date(Math.max(endedAt.getTime() + 31 * 60_000, local('08:16').getTime())));
    assert.equal(stored(s).phase, 'off_duty');
    assert.equal(stored(s).position, null);
  });

  it('a tick clears coordinates after a trip although the vehicle\'s own next trip is due', async () => {
    const s = await Scenario.create(germanSchool([
      { id: TRIP, serviceDate: DATE, start: '07:30' },
      { id: TRIP_B, serviceDate: DATE, start: '08:20' }, // window 08:05–09:05
    ]));
    await s.feed(run(s, local('07:29')).fixes);
    const endedAt = s.store.instance(TRIP).endedAt;
    assert.ok(endedAt);
    await s.tickAt(new Date(endedAt.getTime() + 31 * 60_000));
    assert.equal(stored(s).position, null);
    assert.equal(stored(s).phase, 'off_duty');
    // The next fix says where the vehicle is: before trip B, without coordinates.
    await at(s, new Date(endedAt.getTime() + 32 * 60_000), DEPOT);
    assert.equal(stored(s).phase, 'before_start');
    assert.equal(stored(s).tripInstanceId, TRIP_B);
  });

  it('back to back: at the next trip\'s first stop right after a trip, "at the first stop" wins over after_trip', async () => {
    const s = await Scenario.create(germanSchool([
      { id: TRIP, serviceDate: DATE, start: '07:30' },
      { id: TRIP_B, serviceDate: DATE, start: '08:00' }, // window from 07:45
    ]));
    await s.feed(run(s, local('07:29')).fixes);
    assert.equal(s.store.instance(TRIP).status, 'completed');
    await at(s, local('07:55'), NEAR_FIRST_STOP);
    assert.equal(stored(s).phase, 'at_start_stop');
    assert.equal(stored(s).tripInstanceId, TRIP_B);
    assert.equal(stored(s).position, null);
    assert.equal(s.engine.atStartStop(TRIP_B)?.sequence, 1);
  });

  it('two vehicles at the first stop of a trip any vehicle may run: the latest is shown; gone once one runs it', async () => {
    const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30', vehicleId: null }]));
    await at(s, local('07:20'), NEAR_FIRST_STOP);
    await s.feed([{ t: local('07:20', 20), xy: { x: 10, y: 10 }, speedKmh: 0, deviceId: DEVICE_2 }]);
    assert.equal(s.engine.atStartStop(TRIP)?.vehicleId, VEHICLE_2);
    await at(s, local('07:20', 40), NEAR_FIRST_STOP);
    assert.equal(s.engine.atStartStop(TRIP)?.vehicleId, VEHICLE);
    await s.feed(run(s, local('07:29')).fixes.slice(0, 30));
    assert.equal(s.store.instance(TRIP).status, 'active');
    assert.equal(s.engine.atStartStop(TRIP), undefined, 'the trip is running');
  });
});

describe('privacy windows: live trips', () => {
  const STOP1: XY = { x: 0, y: 0 };
  const STOP5: XY = { x: 800, y: 400 };

  it('a trip with start and destination times: coordinates from its window, never after visible_until', async () => {
    const s = await Scenario.create(germanSchool([]));
    s.clock.set(local('06:00'));
    // School excursion: leaves stop 1 at 09:00, at stop 5 at 09:30; visible until 09:50
    // (window 08:45–10:00, cut at visible_until).
    s.addLiveTrip({
      id: 'L1', serviceDate: DATE, visibleUntil: local('09:50'),
      stops: [{ sequence: 1, at: STOP1, plannedDeparture: local('09:00') }, { sequence: 2, at: STOP5, plannedArrival: local('09:30') }],
    });
    await s.reload();

    await at(s, local('08:40'), STOP1);
    assert.equal(stored(s).phase, 'off_duty', 'before the window');
    assert.equal(stored(s).position, null);

    // A live trip with planned times starts when its window opens (staff planned it for this vehicle).
    await at(s, local('08:50'), STOP1);
    assert.equal(s.store.instance('L1').status, 'active');
    assert.equal(stored(s).phase, 'on_trip');
    assert.ok(stored(s).position);

    const t = new Track(s.shape, local('09:00'), { startXY: STOP1, intervalS: 30 });
    t.goTo(STOP5, 20).dwell(60 * 60); // Waits at the destination, through visible_until.
    const beforeEnd = t.fixes.filter((f) => f.t <= local('09:49'));
    await s.feed(beforeEnd);
    assert.equal(stored(s).phase, 'on_trip');
    assert.equal(stored(s).tripInstanceId, 'L1');

    // The first fix after visible_until: the trip is completed and nothing is stored.
    const after = t.fixes.filter((f) => f.t > local('09:50'));
    await s.feed(after.slice(0, 1));
    assert.equal(s.store.instance('L1').status, 'completed');
    assert.equal(stored(s).phase, 'off_duty', 'no grace after visible_until');
    assert.equal(stored(s).position, null);
    await s.feed(after.slice(1));
    assert.equal(stored(s).phase, 'off_duty');
    assert.ok(s.store.vehicleState.get(VEHICLE)?.lastTripEndedAt);
  });

  it('a trip ended at its destination keeps coordinates only until visible_until', async () => {
    const s = await Scenario.create(germanSchool([]));
    s.clock.set(local('06:00'));
    s.addLiveTrip({
      id: 'L2', serviceDate: DATE, visibleUntil: local('09:50'),
      stops: [{ sequence: 1, at: STOP1, plannedDeparture: local('09:00') }, { sequence: 2, at: STOP5, plannedArrival: local('09:30') }],
    });
    await s.reload();
    const t = new Track(s.shape, local('08:59'), { startXY: STOP1, intervalS: 30 });
    t.dwell(60).goTo(STOP5, 20).dwell(120).goTo({ x: 800, y: 1200 }, 20).dwell(60);
    await s.feed(t.fixes);
    assert.equal(s.store.instance('L2').status, 'completed');
    assert.equal(stored(s).phase, 'after_trip');
    assert.ok(stored(s).position);
    await s.tickAt(local('09:51'));
    assert.equal(stored(s).phase, 'off_duty');
    assert.equal(stored(s).position, null);
  });

  it('a trip without planned times keeps coordinates only 30 min after it ended (its window runs to the end of the day)', async () => {
    const s = await Scenario.create(germanSchool([]));
    s.clock.set(local('06:00'));
    s.addLiveTrip({ id: 'L4', serviceDate: DATE, createdAt: local('08:00'), stops: [{ sequence: 1, at: STOP1 }, { sequence: 2, at: STOP5 }] });
    await s.reload();
    const t = new Track(s.shape, local('09:00'), { startXY: STOP1, intervalS: 30 });
    t.dwell(60).goTo(STOP5, 20).dwell(120).goTo({ x: 800, y: 1200 }, 20).dwell(60);
    await s.feed(t.fixes);
    assert.equal(s.store.instance('L4').status, 'completed');
    const endedAt = s.store.instance('L4').endedAt;
    assert.ok(endedAt);
    await at(s, new Date(endedAt.getTime() + 20 * 60_000), { x: 900, y: 1300 }, 20);
    assert.equal(stored(s).phase, 'after_trip');
    await at(s, new Date(endedAt.getTime() + 35 * 60_000), { x: 900, y: 1400 }, 20);
    assert.equal(stored(s).phase, 'off_duty');
    assert.equal(stored(s).position, null);
    await at(s, local('18:00'), { x: 900, y: 1500 }, 20);
    assert.equal(stored(s).phase, 'off_duty', 'not until the end of the service day');
  });

  it('a trip on a pattern without a start time: at its first stop before departure, then on the trip', async () => {
    const s = await Scenario.create(germanSchool([]));
    s.clock.set(local('06:00'));
    s.addLiveTrip({ id: 'L3', serviceDate: DATE, onPattern: true, createdAt: local('07:00') });
    await s.reload();
    await at(s, local('06:59'), NEAR_FIRST_STOP);
    assert.equal(stored(s).phase, 'off_duty', 'before it was saved');
    await at(s, local('07:10'), NEAR_FIRST_STOP);
    assert.equal(stored(s).phase, 'at_start_stop');
    assert.equal(stored(s).tripInstanceId, 'L3');
    assert.equal(stored(s).position, null);
    assert.equal(s.engine.atStartStop('L3')?.sequence, 1);
    await s.feed(run(s, local('07:11')).fixes.slice(0, 30));
    assert.equal(s.store.instance('L3').status, 'active');
    assert.equal(stored(s).phase, 'on_trip');
    assert.equal(s.engine.atStartStop('L3'), undefined);
  });
});

describe('a long wait at the first stop: the phone pauses its positions (vehicle-app#197)', () => {
  const since = local('07:16', 10).toISOString(); // The track's first fix.
  /** The bus stands at the first stop from 07:16; the phone pauses at 07:21 (its last fix). */
  const waitUntilPause = (s: Scenario): Track => new Track(s.shape, local('07:16'), { startXY: NEAR_FIRST_STOP, intervalS: 10 }).dwell(300);

  it('stays "at the first stop" through the pause until the bus leaves; no coordinates before that', async () => {
    const t = await setup();
    const s = t.s;
    await s.feed(waitUntilPause(s).fixes, { tickEveryS: 30 });
    for (const m of ['07:24', '07:28', '07:29']) {
      await s.tickAt(local(m));
      for (const uid of [ETA_MEMBER, MAP_MEMBER]) {
        const trip = await tripOf(t, uid);
        assert.deepEqual(trip.atStartStop, { sequence: 1, since }, m);
        assert.equal(trip.status, 'planned');
        assert.equal(trip.vehicle, null, 'no coordinates');
        assert.equal(trip.lastSeenAt, null);
      }
    }
    // The bus pulls away: the phone resumes, the trip starts.
    await s.feed(run(s, local('07:30')).fixes.slice(0, 30), { tickEveryS: 30 });
    assert.equal(s.store.instance(TRIP).status, 'active');
    await t.hub.reload();
    const trip = await tripOf(t, MAP_MEMBER);
    assert.equal(trip.atStartStop, null);
    assert.ok(trip.vehicle);
  });

  it('the bus leaves the stop without starting the trip: gone with the first position elsewhere', async () => {
    const t = await setup();
    const s = t.s;
    await s.feed(waitUntilPause(s).fixes);
    await s.tickAt(local('07:27'));
    assert.ok(s.engine.atStartStop(TRIP));
    await at(s, local('07:28'), DEPOT, 20);
    assert.equal(s.engine.atStartStop(TRIP), undefined);
    assert.equal((await tripOf(t, ETA_MEMBER)).atStartStop, null);
  });

  it('a heartbeat (one position every 15 min while paused) keeps it, with the same since', async () => {
    const t = await setup();
    const s = t.s;
    await s.feed(waitUntilPause(s).fixes);
    await s.tickAt(local('07:35'));
    await at(s, local('07:36', 20), NEAR_FIRST_STOP);
    await s.tickAt(local('07:50'));
    assert.deepEqual((await tripOf(t, ETA_MEMBER)).atStartStop, { sequence: 1, since }, 'a late departure');
  });

  it('a phone that never returns: gone 17 min after its last position, and observers are told', async () => {
    const t = await setup();
    const s = t.s;
    const told: string[] = [];
    s.observers.push({ tripsReloaded: () => undefined, tripUpdated: () => undefined, atStartStopChanged: (i) => { told.push(i.id); } });
    await s.restart();
    await s.feed(waitUntilPause(s).fixes);
    assert.deepEqual(told, [TRIP], 'when it came');
    await s.tickAt(local('07:37'));
    assert.ok(s.engine.atStartStop(TRIP));
    await s.tickAt(local('07:38', 5));
    assert.equal(s.engine.atStartStop(TRIP), undefined);
    assert.equal((await tripOf(t, ETA_MEMBER)).atStartStop, null);
    assert.deepEqual(told, [TRIP, TRIP], 'and when it went');
    assert.equal(s.store.instance(TRIP).status, 'planned', 'never started');
  });

  it('a bus that only stopped briefly is not taken as waiting: gone after staleAfterS', async () => {
    const { s } = await setup();
    await s.feed(new Track(s.shape, local('07:14'), { startXY: { x: -2500, y: 0 }, intervalS: 10 }).goTo({ x: -200, y: 0 }, 25).fixes.filter((f) => f.t < local('07:20')));
    await at(s, local('07:20'), NEAR_FIRST_STOP, 3);
    assert.ok(s.engine.atStartStop(TRIP));
    await s.tickAt(local('07:22', 5));
    assert.equal(s.engine.atStartStop(TRIP), undefined);
  });

  it('a bus that moves at its last position there is not taken as waiting, however long it stood', async () => {
    const { s } = await setup();
    await s.feed(waitUntilPause(s).fixes);
    await at(s, local('07:21', 10), { x: -20, y: 0 }, 20);
    await s.tickAt(local('07:23', 15));
    assert.equal(s.engine.atStartStop(TRIP), undefined);
  });

  it('parked before the window opened, the phone already paused: waiting from its next position on', async () => {
    const { s } = await setup();
    await s.feed(new Track(s.shape, local('07:07'), { startXY: NEAR_FIRST_STOP, intervalS: 10 }).dwell(300).fixes);
    await s.tickAt(local('07:16'));
    assert.equal(s.engine.atStartStop(TRIP), undefined);
    await at(s, local('07:27'), NEAR_FIRST_STOP);
    await s.tickAt(local('07:35'));
    assert.ok(s.engine.atStartStop(TRIP));
  });

  it('a stay is forgotten an hour after its last position: a later short stop there is not a pause', async () => {
    const { s } = await setup();
    await at(s, local('06:00'), NEAR_FIRST_STOP);
    await s.tickAt(local('07:01'));
    await at(s, local('07:20'), NEAR_FIRST_STOP, 3);
    await s.tickAt(local('07:22', 5));
    assert.equal(s.engine.atStartStop(TRIP), undefined);
  });

  it('no signal while waiting: positions that arrive later keep it', async () => {
    const { s } = await setup();
    const shown: boolean[] = [];
    s.observers.push({ tripsReloaded: () => undefined, tripUpdated: () => undefined, atStartStopChanged: () => { shown.push(s.engine.atStartStop(TRIP) !== undefined); } });
    await s.restart();
    await s.feed(waitUntilPause(s).fixes, { latencyS: 5 * 60 });
    assert.ok(s.engine.atStartStop(TRIP));
    assert.deepEqual(shown, [false, true], 'observers are told once it counts');
    await s.tickAt(local('07:30'));
    assert.ok(s.engine.atStartStop(TRIP));
  });

  it('observers are told again only if it no longer counted meanwhile', async () => {
    const { s } = await setup();
    const told: string[] = [];
    s.observers.push({ tripsReloaded: () => undefined, tripUpdated: () => undefined, atStartStopChanged: (i) => { told.push(i.id); } });
    await s.restart();
    await s.feed(waitUntilPause(s).fixes);
    await at(s, local('07:36'), NEAR_FIRST_STOP);
    assert.equal(told.length, 1, 'a position during the pause changes nothing');
    await at(s, local('07:55'), NEAR_FIRST_STOP);
    assert.equal(told.length, 2, 'it was gone since 07:53, no tick in between');
  });

  it('the trip given to another bus: the paused one no longer waits for it', async () => {
    const { s } = await setup();
    await s.feed(waitUntilPause(s).fixes);
    s.store.rows.instances = s.store.rows.instances.map((i) => (i.id === TRIP ? { ...i, vehicleId: VEHICLE_2 } : i));
    s.clock.set(local('07:25'));
    await s.reload();
    assert.equal(s.engine.atStartStop(TRIP), undefined);
  });

  it('the trip moved to later, its window not open any more: no bus waits for it', async () => {
    const { s } = await setup();
    await s.feed(waitUntilPause(s).fixes);
    s.store.rows.instances = s.store.rows.instances.map((i) => (i.id === TRIP ? { ...i, startTimeS: 9 * 3600 } : i));
    s.clock.set(local('07:25'));
    await s.reload();
    assert.equal(s.engine.atStartStop(TRIP), undefined);
  });

  describe('with a shift\'s phone', () => {
    const PHONE = 'PHONE-TANAKA';
    async function pausedOnShift(): Promise<Scenario> {
      const { s } = await setup();
      s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: true }));
      s.store.rows.shifts.push({ id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE, startedAt: local('07:00'), plannedEndAt: null, vehicleActive: true });
      await s.restart();
      await s.feed(waitUntilPause(s).fixes.map((f) => ({ ...f, deviceId: PHONE })));
      await s.tickAt(local('07:25'));
      assert.ok(s.engine.atStartStop(TRIP), 'during the shift');
      return s;
    }

    it('the crew ends the shift: the bus no longer counts as waiting', async () => {
      const s = await pausedOnShift();
      s.store.rows.shifts = [];
      await s.engine.reloadShifts();
      assert.equal(s.engine.atStartStop(TRIP), undefined);
      await s.tickAt(local('07:25', 30));
      assert.equal(s.engine.atStartStop(TRIP), undefined);
    });

    it('the shift moved to another bus (signed in on the wrong one): the first bus no longer counts', async () => {
      const s = await pausedOnShift();
      s.store.rows.shifts = s.store.rows.shifts.map((x) => ({ ...x, vehicleId: VEHICLE_2 }));
      await s.engine.reloadShifts();
      assert.equal(s.engine.atStartStop(TRIP), undefined);
    });

    it('another phone takes over: it has to stand 4 minutes itself', async () => {
      const s = await pausedOnShift();
      s.store.rows.shifts = s.store.rows.shifts.map((x) => ({ ...x, deviceId: 'PHONE-SUZUKI' }));
      await s.engine.reloadShifts();
      await s.feed([{ t: local('07:25', 10), xy: NEAR_FIRST_STOP, speedKmh: 0, deviceId: 'PHONE-SUZUKI' }]);
      assert.ok(s.engine.atStartStop(TRIP));
      await s.tickAt(local('07:27', 20));
      assert.equal(s.engine.atStartStop(TRIP), undefined);
    });

    it('a new shift with the same phone after a break: the stay of the earlier shift does not count', async () => {
      const s = await pausedOnShift();
      const shift = s.store.rows.shifts[0];
      assert.ok(shift);
      s.store.rows.shifts = [];
      await s.engine.reloadShifts();
      await s.tickAt(local('07:25', 30));
      s.store.rows.shifts = [{ ...shift, id: 'shift-2', startedAt: local('07:27') }];
      await s.engine.reloadShifts();
      await s.feed([{ t: local('07:28'), xy: NEAR_FIRST_STOP, speedKmh: 3, deviceId: PHONE }]);
      assert.ok(s.engine.atStartStop(TRIP));
      await s.tickAt(local('07:30', 10));
      assert.equal(s.engine.atStartStop(TRIP), undefined);
    });

    it('the shift goes on without its phone: the bus no longer counts', async () => {
      const s = await pausedOnShift();
      s.store.rows.shifts = s.store.rows.shifts.map((x) => ({ ...x, deviceId: null }));
      await s.engine.reloadShifts();
      assert.equal(s.engine.atStartStop(TRIP), undefined);
    });
  });
});
