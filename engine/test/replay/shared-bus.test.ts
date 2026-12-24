/**
 * Two open shifts on one bus (vehicle-app#186, item 7): a driver started
 * without signal, and the start reached the server while another driver's
 * shift was open on the same bus. Both are kept. Riders see no live data of
 * the bus until one shift is left; then that shift's positions count, also
 * those sent meanwhile.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LiveHub } from '../../src/live/hub.ts';
import { routeView, type RouteView } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import type { ShiftRow } from '../../src/store/store.ts';
import { OPERATOR, ROUTE, Scenario, subscription, VEHICLE, type Fix } from './harness.ts';
import { AUDIENCE, MemoryLiveStore } from './live.ts';
import { EXAMPLE_M, exampleRoute, exampleRun } from './routes.ts';

const DATE = '2026-11-30';
const TRIP = '00000000-0000-4000-8000-0000000007b1';
const RIDER = '0f000000-0000-4000-8000-0000000000b1';
const A = 'PHONE-TANAKA';
const B = 'PHONE-SATO';

type Shown = RouteView['trips'][number] & { stops: NonNullable<RouteView['trips'][number]['stops']> };

interface Setup {
  s: Scenario;
  /** The trip as the rider sees it now. */
  trip: () => Promise<Shown>;
}

/** Shift A is open since 07:10; the live API shows the map to the rider. */
async function setup(): Promise<Setup> {
  const s = await Scenario.create(exampleRoute([{ id: TRIP, serviceDate: DATE, start: '07:30' }]), {}, { subscriptions: [subscription('f1', 6)] });
  s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
  const live = new MemoryLiveStore(s, {
    visibility: 'invited_map',
    memberships: [{ deviceId: RIDER, audienceId: AUDIENCE, operatorId: OPERATOR }],
    audienceRoutes: [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }],
  });
  const hub = new LiveHub({
    store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips,
    atStartStop: (id) => s.engine.atStartStop(id), withheld: (id) => s.engine.withheld(id),
    staleAfterS: s.thresholds.staleAfterS, debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: 7 * 24 * 3600,
  });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  await open(s, { id: 'shift-a', deviceId: A, startedAt: min(s, -20) });
  return {
    s,
    trip: async () => {
      await hub.reload();
      const ctx = hub.context();
      assert.ok(ctx);
      const v = routeView(ctx, { uid: RIDER }, ROUTE)?.trips.find((x) => x.id === TRIP);
      assert.ok(v?.stops);
      return { ...v, stops: v.stops };
    },
  };
}

const min = (s: Scenario, m: number): Date => new Date(s.tripStart(TRIP).getTime() + m * 60_000);

async function open(s: Scenario, o: Partial<ShiftRow>): Promise<void> {
  s.store.rows.shifts.push({
    id: 'shift-b', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: B, startedAt: min(s, -10), plannedEndAt: null, vehicleActive: true, ...o,
  });
  await s.engine.reloadShifts();
}

/** The driver ends the shift. */
async function end(s: Scenario, id: string, endedAt = s.clock.now()): Promise<void> {
  const shift = s.store.rows.shifts.find((x) => x.id === id);
  assert.ok(shift?.deviceId);
  s.store.rows.shifts = s.store.rows.shifts.filter((x) => x.id !== id);
  s.store.endedShiftRows.push({ id, operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: shift.deviceId, startedAt: shift.startedAt, endedAt, automatic: false });
  await s.engine.reloadShifts();
  await s.engine.tick();
  await s.alerts.idle();
}

const from = (fixes: readonly Fix[], deviceId: string): Fix[] => fixes.map((f) => ({ ...f, deviceId }));

/** The run in two parts, cut after the bus left the second stop. */
function run(s: Scenario): { first: Fix[]; second: Fix[] } {
  const { fixes } = exampleRun(s, TRIP);
  const cut = fixes.findIndex((f) => f.xy.x > EXAMPLE_M[2] + 300);
  return { first: fixes.slice(0, cut), second: fixes.slice(cut) };
}

/** The other phone at home meanwhile, far from the route. */
const elsewhere = (fixes: readonly Fix[]): Fix[] => fixes.map((f) => ({ t: new Date(f.t.getTime() + 1000), xy: { x: 500, y: 9000 }, speedKmh: 0 }));
const inOrder = (...lists: Fix[][]): Fix[] => lists.flat().sort((a, b) => a.t.getTime() - b.t.getTime());

describe('two shifts share a bus', () => {
  it('riders get no position and no arrival times from then on, and no alert', async () => {
    const { s, trip } = await setup();
    const { first, second } = run(s);
    await s.feed(from(first, A));
    assert.ok((await trip()).vehicle, 'live before');
    assert.ok((await trip()).stops.some((x) => x.eta !== null));
    const progress = s.store.instance(TRIP).progressM;
    await open(s, { receivedAt: s.clock.now() });
    const hidden = await trip();
    assert.equal(hidden.vehicle, null);
    assert.equal(hidden.stale, true);
    assert.equal(hidden.delayS, null);
    assert.ok(hidden.stops.every((x) => x.eta === null));
    assert.ok(hidden.stops.every((x) => x.scheduledArrival !== null), 'the timetable stays');
    const outcomes = await s.feed(inOrder(from(second, A), from(elsewhere(second), B)));
    assert.ok(outcomes.every((o) => o === 'held'), 'both phones');
    assert.equal((await trip()).vehicle, null);
    assert.ok((await trip()).stops.every((x) => x.eta === null));
    assert.equal(s.store.instance(TRIP).progressM, progress, 'neither moves the trip');
    assert.deepEqual(s.sender.kinds(), []);
  });

  it('one shift left: its positions count, also those sent meanwhile, and the bus is live again', async () => {
    const { s, trip } = await setup();
    const { first, second } = run(s);
    await s.feed(from(first, A));
    await open(s, { receivedAt: s.clock.now() });
    const half = second.slice(0, 40);
    await s.feed(inOrder(from(half, A), from(elsewhere(half), B)));
    await end(s, 'shift-b');
    assert.equal(s.engine.withheld(VEHICLE), false);
    const view = await trip();
    assert.ok(view.vehicle, 'live again');
    assert.equal(view.stale, false);
    assert.equal(view.offRoute, false, 'the other phone\'s positions are gone');
    await s.feed(from(second.slice(40), A));
    assert.deepEqual(Object.values(s.states(TRIP)), ['departed', 'departed', 'departed', 'departed', 'departed', 'departed']);
    assert.ok(s.store.recentPositions.every((r) => r.shiftId === 'shift-a'));
  });

  it('the other way round: the driver who started without signal was on the bus', async () => {
    const { s } = await setup();
    const { fixes } = exampleRun(s, TRIP);
    s.clock.set(min(s, -5));
    await open(s, { startedAt: min(s, -15), receivedAt: s.clock.now() });
    await s.feed(inOrder(from(fixes, B), from(elsewhere(fixes), A)));
    await end(s, 'shift-a');
    assert.equal(s.store.instance(TRIP).status, 'completed');
    assert.equal(s.state(TRIP, 6), 'departed');
    assert.ok(s.store.recentPositions.every((r) => r.shiftId === 'shift-b'));
  });

  it('a bus waiting at the first stop is no longer said to be there', async () => {
    const { s } = await setup();
    await s.feed([{ t: min(s, -6), xy: { x: 0, y: 0 }, speedKmh: 0, deviceId: A }]);
    assert.ok(s.engine.atStartStop(TRIP));
    await open(s, { receivedAt: s.clock.now() });
    assert.equal(s.engine.atStartStop(TRIP), undefined);
  });

  it('a second shift without a tracking phone changes nothing', async () => {
    const { s } = await setup();
    await open(s, { deviceId: null });
    assert.equal(s.engine.withheld(VEHICLE), false);
    const outcomes = await s.feed(from(exampleRun(s, TRIP).fixes, A));
    assert.ok(outcomes.every((o) => o === 'processed'));
  });

  it('a failed write while catching up loses nothing: the next tick goes on', async () => {
    const { s } = await setup();
    const { fixes } = exampleRun(s, TRIP);
    await open(s, { receivedAt: s.clock.now() });
    await s.feed(from(fixes, A));
    s.store.failNext = 1;
    s.store.rows.shifts = s.store.rows.shifts.filter((x) => x.id !== 'shift-b');
    await s.engine.reloadShifts();
    await s.engine.tick();
    await s.engine.tick();
    assert.equal(s.store.failNext, 0, 'the write failed once');
    assert.equal(s.store.instance(TRIP).status, 'completed');
    assert.equal(s.state(TRIP, 6), 'departed');
  });

  it('each shift ends by itself by its own phone; a start that just arrived gets time first', async () => {
    const { s } = await setup();
    s.store.rows.instances = [];
    await s.restart();
    await s.engine.reloadShifts();
    const at = (m: number): Date => min(s, m);
    s.clock.set(at(60));
    // Started without signal three hours ago, received now.
    await open(s, { startedAt: at(-120), receivedAt: s.clock.now() });
    await s.tickAt(at(61));
    assert.equal(s.store.endedShifts.length, 0);
    for (let m = 65; m <= 260; m += 5) {
      await s.feed([{ t: at(m), xy: { x: 0, y: -900 }, speedKmh: 0, deviceId: B }]);
      await s.engine.tick();
    }
    assert.deepEqual(s.store.endedShifts.map((e) => e.id), ['shift-a'], 'A\'s phone was silent');
    assert.equal(s.engine.withheld(VEHICLE), false);
  });
});

describe('an ended shift that overlapped another', () => {
  it('its late positions do not run the trip of the driver on the bus', async () => {
    const { s, trip } = await setup();
    const { first, second } = run(s);
    await s.feed(from(first, A));
    // B's start and end both arrive now: B had the bus too, says the phone.
    s.store.endedShiftRows.push({ id: 'shift-b', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: B, startedAt: min(s, -10), endedAt: min(s, 60) });
    await s.engine.reloadShifts();
    const lastA = first.at(-1);
    assert.ok(lastA);
    const out = await s.feed([{ t: new Date(lastA.t.getTime() + 1000), xy: { x: 3000, y: 0 }, speedKmh: 30, deviceId: B }]);
    assert.notDeepEqual(out, ['processed']);
    assert.ok((await trip()).vehicle);
    await s.feed(from(second, A));
    assert.equal(s.state(TRIP, 6), 'departed');
  });
});
