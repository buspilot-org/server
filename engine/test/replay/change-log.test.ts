/**
 * The engine's cache following the change log (core/replica.ts, server#283):
 * trip instance and stop event rows take effect without a cache reload.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EngineReplica } from '../../src/core/replica.ts';
import { silentLogger } from '../../src/log.ts';
import type { RowChange } from '../../src/store/replication.ts';
import type { InstanceRow } from '../../src/store/store.ts';
import { Scenario, subscription } from './harness.ts';
import { exampleRoute, exampleRun } from './routes.ts';

const T1 = [{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }];

function replica(s: Scenario): EngineReplica {
  return new EngineReplica({
    engine: s.engine,
    loadInstanceRows: (_now, ids) => Promise.resolve(s.store.rows.instances.filter((i) => ids.includes(i.id)).map((i) => structuredClone(i))),
    log: silentLogger,
    now: () => s.clock.now(),
  });
}

/** A trip_instance row as the publication sends it. */
function tripRow(r: InstanceRow): Record<string, unknown> {
  return {
    id: r.id, operator_id: r.operatorId, service_date: r.serviceDate, kind: r.kind, trip_id: r.tripId, pattern_id: r.kind === 'live' ? r.patternId : null,
    route_id: r.routeId, vehicle_id: r.vehicleId, status: r.status, started_by: r.startedBy, progress_m: r.progressM, progress_at: r.progressAt,
    last_confirmed_stop_sequence: r.lastConfirmedStopSequence, off_route_since: r.offRouteSince, title: r.title, visible_until: r.visibleUntil,
    started_at: r.startedAt, ended_at: r.endedAt, created_at: r.createdAt, not_before: r.notBefore, planned_start: r.plannedStart, run: r.run,
  };
}

const update = (r: InstanceRow, patch: Partial<InstanceRow> = {}): RowChange => ({ op: 'update', table: 'trip_instance', row: tripRow({ ...r, ...patch }) });
const settle = (s: Scenario): Promise<void> => new Promise((resolve) => { setImmediate(() => { void s.alerts.idle().then(resolve); }); });

describe('engine cache: change log', () => {
  it('cancelled mid-run: alerts go out on the change, without a cache reload', async () => {
    const s = await Scenario.create(exampleRoute(T1), {}, { subscriptions: [subscription('A', 2), subscription('B', 5)] });
    const r = replica(s);
    const start = s.tripStart('T1');
    const fixes = exampleRun(s, 'T1').fixes;
    await s.feed(fixes.filter((f) => f.t < new Date(start.getTime() + 4 * 60_000)));
    assert.equal(s.state('T1', 2), 'departed');
    const before = s.sender.sent.length;
    const row = s.store.instance('T1');
    row.status = 'cancelled';
    r.apply([update(row)]);
    await settle(s);
    assert.deepEqual(s.sender.sent.slice(before).map((m) => `${m.payload.data.subscription_id ?? ''}:${m.payload.data.kind ?? ''}`), ['B:cancelled']);
    assert.equal(s.engine.instanceRow('T1')?.status, 'cancelled');
  });

  it('cancelled and restored within one batch: no alert (only the last image counts)', async () => {
    const s = await Scenario.create(exampleRoute(T1), {}, { subscriptions: [subscription('B', 5)] });
    s.clock.set(new Date(s.tripStart('T1').getTime() - 30 * 60_000));
    const r = replica(s);
    const row = s.store.instance('T1');
    r.apply([update(row, { status: 'cancelled' }), update(row, { status: 'planned' })]);
    await settle(s);
    assert.deepEqual(s.sender.kinds(), []);
    assert.equal(s.engine.instanceRow('T1')?.status, 'planned');
  });

  it('a new trip instance is read by id; a deleted one leaves the cache; stop events are patched', async () => {
    const s = await Scenario.create(exampleRoute([...T1, { id: 'T2', serviceDate: '2026-11-24', start: '09:30' }]));
    s.clock.set(new Date(s.tripStart('T1').getTime() - 30 * 60_000));
    const r = replica(s);
    // T2 as if it were created after the cache was loaded.
    const t2 = s.store.instance('T2');
    r.apply([{ op: 'delete', table: 'trip_instance', row: { id: 'T2' } }]);
    assert.equal(s.engine.instanceRow('T2'), undefined);
    r.apply([{ op: 'insert', table: 'trip_instance', row: tripRow(t2) }]);
    await settle(s);
    assert.equal(s.engine.instanceRow('T2')?.id, 'T2', 'read by id');
    // An ETA on T1's stop 3, then a blank row again.
    const eta = new Date(s.tripStart('T1').getTime() + 6 * 60_000);
    r.apply([{ op: 'update', table: 'stop_event', row: { trip_instance_id: 'T1', stop_sequence: 3, state: 'upcoming', eta, arrived_at: null, departed_at: null, passed_at: null } }]);
    assert.deepEqual(s.engine.instanceRow('T1')?.stopEvents.find((e) => e.sequence === 3)?.eta, eta);
    r.apply([{ op: 'update', table: 'stop_event', row: { trip_instance_id: 'T1', stop_sequence: 3, state: 'upcoming', eta: null, arrived_at: null, departed_at: null, passed_at: null } }]);
    assert.equal(s.engine.instanceRow('T1')?.stopEvents.find((e) => e.sequence === 3), undefined, 'blank rows are dropped, as in the snapshot');
  });

  it('a vehicle change on a planned trip takes effect at once', async () => {
    const s = await Scenario.create(exampleRoute(T1));
    s.clock.set(new Date(s.tripStart('T1').getTime() - 30 * 60_000));
    const r = replica(s);
    r.apply([update(s.store.instance('T1'), { vehicleId: 'veh-2' })]);
    assert.equal(s.engine.instanceRow('T1')?.vehicleId, 'veh-2');
    assert.equal(s.engine.trips.get('T1')?.progress.vehicleId, 'veh-2');
  });

  it('a change of a trip read meanwhile is replayed on top of the read', async () => {
    const s = await Scenario.create(exampleRoute([...T1, { id: 'T2', serviceDate: '2026-11-24', start: '09:30' }]));
    s.clock.set(new Date(s.tripStart('T1').getTime() - 30 * 60_000));
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const r = new EngineReplica({
      engine: s.engine,
      loadInstanceRows: async (_now, ids) => {
        const rows = s.store.rows.instances.filter((i) => ids.includes(i.id)).map((i) => structuredClone(i));
        await gate;
        return rows;
      },
      log: silentLogger,
      now: () => s.clock.now(),
    });
    const t2 = s.store.instance('T2');
    r.apply([{ op: 'delete', table: 'trip_instance', row: { id: 'T2' } }]);
    r.apply([{ op: 'insert', table: 'trip_instance', row: tripRow(t2) }]);
    r.apply([update(t2, { vehicleId: 'veh-2' })]);
    release();
    await settle(s);
    assert.equal(s.engine.instanceRow('T2')?.vehicleId, 'veh-2');
  });

  it('a full reload whose snapshot predates a change: the change is read again after it', async () => {
    const s = await Scenario.create(exampleRoute(T1), {}, { subscriptions: [subscription('B', 5)] });
    s.clock.set(new Date(s.tripStart('T1').getTime() - 30 * 60_000));
    const r = replica(s);
    // The reload reads now, and finishes only after the cancellation arrived.
    const read = s.store.loadSnapshot();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    s.store.loadSnapshot = () => gate.then(() => read);
    const reload = s.engine.reload();
    const row = s.store.instance('T1');
    row.status = 'cancelled';
    r.apply([update(row)]);
    assert.equal(s.engine.trips.get('T1')?.progress.status, 'cancelled');
    release();
    await reload;
    await settle(s);
    await settle(s);
    assert.equal(s.engine.trips.get('T1')?.progress.status, 'cancelled', 'not undone by the older snapshot');
    assert.equal(s.engine.instanceRow('T1')?.status, 'cancelled');
    assert.deepEqual(s.sender.kinds(), ['cancelled@5'], 'one alert');
  });

  it('a planned start saved for a live trip counts at once, without a cache reload (server#355)', async () => {
    const s = await Scenario.create(exampleRoute(T1));
    s.addLiveTrip({ id: 'X', serviceDate: '2026-11-24', onPattern: true });
    await s.reload();
    assert.equal(s.engine.trips.get('X')?.instance.timedStart, false);
    const plannedStart = new Date(s.tripStart('T1').getTime() + 15 * 60_000);
    replica(s).apply([update(s.store.instance('X'), { plannedStart })]);
    const inst = s.engine.trips.get('X')?.instance;
    assert.equal(inst?.timedStart, true);
    assert.deepEqual(inst.startAt, plannedStart);
  });

  it('truncating trip_instance asks for a new sync', () => {
    return Scenario.create(exampleRoute(T1)).then((s) => {
      assert.throws(() => { replica(s).apply([{ op: 'truncate', table: 'trip_instance' }]); }, /truncated/);
    });
  });
});
