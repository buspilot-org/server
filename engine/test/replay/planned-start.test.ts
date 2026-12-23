/**
 * Live trips on a pattern with a planned start (server#355), end to end: an
 * extra run near a scheduled one of the same bus is told apart by the
 * nearest planned start; riders get planned times and a delay.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serviceTime } from '../../src/core/time.ts';
import type { LiveInstanceRow } from '../../src/live/types.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { tripView } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { DEVICE_2, OPERATOR, PATTERN, ROUTE, Scenario, TZ, Track, VEHICLE, VEHICLE_2, subscription } from './harness.ts';
import { MemoryLiveStore } from './live.ts';
import { EXAMPLE_M, exampleRoute } from './routes.ts';

const DATE = '2026-11-24';
const local = (hhmm: string, s = 0): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return serviceTime(DATE, (h ?? 0) * 3600 + (m ?? 0) * 60 + s, TZ);
};

/** The example route driven once, leaving the first stop at `leaves` (about 11 minutes). */
function run(s: Scenario, leaves: Date, deviceId?: string): Track {
  const t = new Track(s.shape, new Date(leaves.getTime() - 60_000));
  t.dwell(60);
  for (const m of [EXAMPLE_M[2], EXAMPLE_M[3], EXAMPLE_M[4], EXAMPLE_M[5], EXAMPLE_M[6]]) t.drive(m - 2, 30).dwell(30);
  t.goTo({ x: 4000, y: 300 }, 15);
  if (deviceId !== undefined) for (const f of t.fixes) f.deviceId = deviceId;
  return t;
}

/** An extra run X (live, on the pattern) and a scheduled trip S of the same bus. */
async function both(opts: { extra: string; scheduled: string; vehicleId?: string | null; subs?: Parameters<typeof subscription>[] }): Promise<Scenario> {
  const s = await Scenario.create(
    exampleRoute([{ id: 'S', serviceDate: DATE, start: opts.scheduled, ...(opts.vehicleId === undefined ? {} : { vehicleId: opts.vehicleId }) }]),
    {}, { subscriptions: (opts.subs ?? []).map((a) => subscription(...a)) },
  );
  s.addLiveTrip({ id: 'X', serviceDate: DATE, onPattern: true, plannedStart: local(opts.extra), createdAt: local('06:00') });
  await s.reload();
  return s;
}

const leftAt = (s: Scenario, id: string): number | undefined => s.store.instance(id).stopEvents.find((e) => e.sequence === 1)?.departedAt?.getTime();
/** The run (by when it left the first stop) the trip was counted for. */
function assertRan(s: Scenario, id: string, leaves: Date): void {
  assert.equal(s.store.instance(id).status, 'completed', `${id} ran`);
  const left = leftAt(s, id);
  assert.ok(left !== undefined && Math.abs(left - leaves.getTime()) < 60_000, `${id} left at ${leaves.toISOString()}`);
}

describe('an extra run and a scheduled one of the same bus', () => {
  it('the extra run first (07:30, left 07:31), then the scheduled one (07:45)', async () => {
    const s = await both({ extra: '07:30', scheduled: '07:45' });
    await s.feed(run(s, local('07:31')).fixes);
    assertRan(s, 'X', local('07:31'));
    assert.equal(s.store.instance('S').status, 'planned');
    await s.feed(run(s, local('07:45')).fixes);
    assertRan(s, 'S', local('07:45'));
    assertRan(s, 'X', local('07:31'));
  });

  it('the scheduled one first (07:30, left 07:31), then the extra run (07:45)', async () => {
    const s = await both({ extra: '07:45', scheduled: '07:30' });
    await s.feed(run(s, local('07:31')).fixes);
    assertRan(s, 'S', local('07:31'));
    assert.equal(s.store.instance('X').status, 'planned', 'a planned live trip does not go before the scheduled one');
    await s.feed(run(s, local('07:45')).fixes);
    assertRan(s, 'X', local('07:45'));
  });

  it('only one of them run: the other stays planned', async () => {
    for (const [extra, scheduled] of [['07:30', '07:45'], ['07:45', '07:30']] as const) {
      for (const leaves of ['07:31', '07:44']) {
        const s = await both({ extra, scheduled });
        await s.feed(run(s, local(leaves)).fixes);
        const ran = (leaves === '07:31') === (extra === '07:30') ? 'X' : 'S';
        assertRan(s, ran, local(leaves));
        assert.equal(s.store.instance(ran === 'X' ? 'S' : 'X').status, 'planned', `extra ${extra}, left ${leaves}`);
        assert.deepEqual(s.transitions(ran === 'X' ? 'S' : 'X'), []);
      }
    }
  });

  it('a late first departure is still the first trip, until the second is nearer', async () => {
    const s = await both({ extra: '07:30', scheduled: '07:45' });
    await s.feed(run(s, local('07:36')).fixes);
    assertRan(s, 'X', local('07:36'));
    await s.feed(run(s, local('07:49')).fixes);
    assertRan(s, 'S', local('07:49'));

    const late = await both({ extra: '07:30', scheduled: '07:45' });
    await late.feed(run(late, local('07:41')).fixes);
    assertRan(late, 'S', local('07:41'));
    assert.equal(late.store.instance('X').status, 'planned');
  });

  it('after an engine restart during the first run the second is still told apart', async () => {
    const s = await both({ extra: '07:30', scheduled: '07:45' });
    const fixes = run(s, local('07:31')).fixes;
    await s.feed(fixes.slice(0, 40));
    assert.equal(s.store.instance('X').status, 'active');
    await s.restart();
    await s.feed(fixes.slice(40));
    await s.feed(run(s, local('07:46')).fixes);
    assertRan(s, 'X', local('07:31'));
    assertRan(s, 'S', local('07:46'));
  });

  it('a scheduled trip any vehicle may run: nearest start; at the same time the bus runs its own extra run and another bus the scheduled one', async () => {
    const s = await both({ extra: '07:30', scheduled: '07:45', vehicleId: null });
    await s.feed(run(s, local('07:31')).fixes);
    assertRan(s, 'X', local('07:31'));
    await s.feed(run(s, local('07:45')).fixes);
    assertRan(s, 'S', local('07:45'));

    const two = await both({ extra: '07:45', scheduled: '07:45', vehicleId: null });
    await two.feed(run(two, local('07:45')).fixes);
    assertRan(two, 'X', local('07:45'));
    assert.equal(two.store.instance('S').status, 'planned');
    await two.feed(run(two, local('07:47'), DEVICE_2).fixes);
    assertRan(two, 'S', local('07:47'));
    assert.equal(two.store.instance('S').vehicleId, VEHICLE_2);
  });

  it('an extra run saved for any vehicle waits until staff choose one, then runs', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'X', serviceDate: DATE, onPattern: true, plannedStart: local('07:30'), vehicleId: null });
    await s.reload();
    await s.feed(run(s, local('07:20')).fixes);
    assert.equal(s.store.instance('X').status, 'planned');
    s.store.instance('X').vehicleId = VEHICLE;
    await s.reload();
    await s.feed(run(s, local('07:40')).fixes);
    assertRan(s, 'X', local('07:40'));
  });

  it('a live trip without a planned start keeps yielding: to the scheduled trip, and to one with a planned start', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'S', serviceDate: DATE, start: '07:45' }]));
    s.addLiveTrip({ id: 'U', serviceDate: DATE, onPattern: true, createdAt: local('06:00') });
    await s.reload();
    await s.feed(run(s, local('07:31')).fixes);
    assertRan(s, 'S', local('07:31'));
    assert.equal(s.store.instance('U').status, 'planned');
    await s.feed(run(s, local('07:45')).fixes);
    assertRan(s, 'U', local('07:45'));

    const p = await Scenario.create(exampleRoute([]));
    p.addLiveTrip({ id: 'U', serviceDate: DATE, onPattern: true, createdAt: local('06:00') });
    p.addLiveTrip({ id: 'X', serviceDate: DATE, onPattern: true, plannedStart: local('07:45') });
    await p.reload();
    await p.feed(run(p, local('07:44')).fixes);
    assertRan(p, 'X', local('07:44'));
    assert.equal(p.store.instance('U').status, 'planned');
  });

  it('a live trip without planned times that started too early gives the bus back when it starts the planned extra run', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'P', serviceDate: DATE, createdAt: local('06:00') }); // Position only.
    s.addLiveTrip({ id: 'X', serviceDate: DATE, onPattern: true, plannedStart: local('07:30') });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30')).dwell(60).fixes);
    assert.equal(s.store.instance('P').status, 'active');
    const fixes = run(s, local('07:31')).fixes;
    await s.feed(fixes.slice(0, 20));
    assert.equal(s.store.instance('P').status, 'planned');
    assert.equal(s.store.instance('X').status, 'active');
    await s.feed(fixes.slice(20));
    assertRan(s, 'X', local('07:31'));
  });
});

describe('window of a live trip with a planned start', () => {
  it('opens 15 minutes before: an earlier run on the same route does not start it', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'X', serviceDate: DATE, onPattern: true, plannedStart: local('09:00') });
    await s.reload();
    await s.feed(run(s, local('07:31')).fixes);
    assert.equal(s.store.instance('X').status, 'planned');
    await s.feed(run(s, local('08:55')).fixes);
    assertRan(s, 'X', local('08:55'));
  });

  it('staff move the planned start while it runs: it runs on', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'X', serviceDate: DATE, onPattern: true, plannedStart: local('09:00') });
    await s.reload();
    const fixes = run(s, local('09:00')).fixes;
    await s.feed(fixes.slice(0, 40));
    for (const moved of ['07:00', '12:00']) {
      s.store.instance('X').plannedStart = local(moved);
      await s.reload();
      await s.feed(fixes.splice(40, 5));
      assert.equal(s.store.instance('X').status, 'active', `moved to ${moved}`);
    }
    await s.feed(fixes.slice(40));
    assertRan(s, 'X', local('09:00'));
  });
});

describe('what riders get', () => {
  /** The live view of trip X for staff, on the engine's state now. */
  async function viewOf(s: Scenario) {
    const r = s.store.instance('X');
    const row: LiveInstanceRow = {
      id: r.id, operatorId: OPERATOR, kind: 'live', tripId: null, patternId: PATTERN, routeId: ROUTE, serviceDate: DATE, status: r.status,
      vehicleId: r.vehicleId, visibleUntil: null, title: r.title, plannedStart: r.plannedStart, startedAt: r.startedAt, endedAt: r.endedAt,
      offRouteSince: null, stopEvents: [...r.stopEvents], plannedStops: [],
    };
    const store = new MemoryLiveStore(s, { visibility: 'public', instances: [row] });
    const hub = new LiveHub({ store, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, staleAfterS: s.thresholds.staleAfterS, debounceMs: 0, minReloadIntervalMs: 0 });
    await hub.reload();
    const ctx = hub.context();
    assert.ok(ctx);
    const view = tripView(ctx, { uid: null }, row);
    assert.ok(view);
    return view;
  }

  it('planned times per stop before the start, and the delay once the bus runs late', async () => {
    const s = await both({ extra: '07:30', scheduled: '07:45' });
    s.clock.set(local('07:00'));
    const before = await viewOf(s);
    assert.equal(before.scheduledStart, local('07:30').toISOString());
    assert.deepEqual(
      before.stops.map((x) => x.scheduledArrival),
      s.def.stops.map((d) => new Date(local('07:30').getTime() + d.arrivalOffsetS * 1000).toISOString()),
    );
    assert.equal(before.scheduledEnd, before.stops.at(-1)?.scheduledArrival);
    assert.equal(before.delayS, null);

    await s.feed(run(s, local('07:35')).fixes.slice(0, 20));
    const running = await viewOf(s);
    assert.equal(running.status, 'active');
    assert.ok(running.delayS !== null && running.delayS > 200 && running.delayS < 400, `about 5 minutes late: ${String(running.delayS)} s`);
  });

  it('without a planned start: no planned times and no delay, as before', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'X', serviceDate: DATE, onPattern: true });
    await s.reload();
    await s.feed(run(s, local('07:35')).fixes.slice(0, 20));
    const view = await viewOf(s);
    assert.equal(view.status, 'active');
    assert.equal(view.scheduledStart, null);
    assert.ok(view.stops.every((x) => x.scheduledArrival === null));
    assert.equal(view.delayS, null);
  });

  it('alerts: the first stop before the planned departure, and "delayed" at a later stop', async () => {
    const s = await both({ extra: '07:30', scheduled: '09:00', subs: [['A', 1], ['B', 6, { triggerValue: 1 }]] });
    s.clock.set(local('07:20'));
    s.alerts.evaluatePlannedStarts();
    await s.alerts.idle();
    assert.deepEqual(s.sender.kinds(), [], 'ten minutes before: too early');
    s.clock.set(local('07:26'));
    s.alerts.evaluatePlannedStarts();
    await s.alerts.idle();
    assert.deepEqual(s.sender.kinds(), ['approaching@1']);
    assert.equal(s.sender.sent[0]?.payload.data.trip_instance_id, 'X');
    await s.feed(run(s, local('07:44')).fixes.slice(0, 25));
    assert.ok(s.sender.kinds().includes('delayed@6'), s.sender.kinds().join());
  });
});
