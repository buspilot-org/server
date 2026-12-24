/**
 * Positions of a shift that arrive after "Change bus" (server#423): each
 * belongs to the bus the shift was on when it was fixed.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OPERATOR, Scenario, subscription, Track, VEHICLE, VEHICLE_2, type Fix } from './harness.ts';
import { EXAMPLE_M, exampleRoute, exampleRun } from './routes.ts';

const DATE = '2026-11-30';
const PHONE = 'PHONE-TANAKA';
const MIN = 60_000;
const plus = (t: Date, min: number): Date => new Date(t.getTime() + min * MIN);

/**
 * The shift drove T1 (07:30) on Bus 1 without signal and changed to Bus 2
 * `changeMin` after the last fix. T2 is Bus 2's trip on the same route, due
 * at the same time.
 */
async function changed(o: { changeMin?: number; startedAt?: (first: Date) => Date } = {}): Promise<{ s: Scenario; fixes: Fix[]; startedAt: Date; changedAt: Date }> {
  const s = await Scenario.create(exampleRoute([
    { id: 'T1', serviceDate: DATE, start: '07:30' },
    { id: 'T2', serviceDate: DATE, start: '07:30', vehicleId: VEHICLE_2 },
  ]));
  s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: true }));
  await s.restart();
  const fixes = exampleRun(s, 'T1').fixes.map((f) => ({ ...f, deviceId: PHONE }));
  const first = fixes[0]?.t;
  const last = fixes.at(-1)?.t;
  assert.ok(first && last);
  const startedAt = o.startedAt?.(first) ?? plus(first, -10);
  const changedAt = plus(last, o.changeMin ?? 2);
  s.clock.set(changedAt);
  s.store.leftBuses = [{ shiftId: 'shift-1', vehicleId: VEHICLE, from: startedAt, to: changedAt }];
  s.store.rows.shifts = [{
    id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE_2, deviceId: PHONE, startedAt, vehicleSince: changedAt, plannedEndAt: null, vehicleActive: true,
  }];
  await s.engine.reloadShifts();
  return { s, fixes, startedAt, changedAt };
}

describe('shifts: positions from before "Change bus"', () => {
  it('open shift: they run the trip of the bus it was on, and not one of the bus it is on now', async () => {
    const { s, fixes } = await changed();
    const out = await s.feed(fixes, { latencyS: 3600 });
    assert.ok(out.every((x) => x === 'processed'), out.join());
    assert.deepEqual([s.store.instance('T1').status, s.store.instance('T1').vehicleId], ['completed', VEHICLE]);
    assert.equal(s.store.instance('T2').status, 'planned');
  });

  it('ended shift: the same', async () => {
    const { s, fixes, startedAt, changedAt } = await changed();
    s.store.rows.shifts = [];
    s.store.endedShiftRows = [{
      id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE_2, deviceId: PHONE, startedAt, vehicleSince: changedAt, endedAt: plus(changedAt, 30), automatic: false,
    }];
    await s.engine.reloadShifts();
    const out = await s.feed(fixes, { latencyS: 3600 });
    assert.ok(out.every((x) => x === 'processed'), out.join());
    assert.deepEqual([s.store.instance('T1').status, s.store.instance('T1').vehicleId], ['completed', VEHICLE]);
    assert.equal(s.store.instance('T2').status, 'planned');
  });

  it('they are history: no arrival times, no alerts and no live position, even if they arrive within seconds', async () => {
    const { s, fixes } = await changed();
    s.store.subscriptions = [subscription('f1', 3)];
    await s.alerts.reloadSubscriptions();
    const out = await s.feed(fixes);
    assert.ok(out.every((x) => x === 'processed'), out.join());
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.equal(s.store.etaWrites, 0);
    assert.deepEqual(s.sender.kinds(), []);
    assert.equal(s.engine.withheld(VEHICLE), true);
    assert.equal(s.engine.withheld(VEHICLE_2), false);
  });

  it('positions from after the change run the new bus\'s trip, live', async () => {
    const { s, fixes } = await changed({ changeMin: -30 });
    const from = fixes.at(-1)?.t;
    assert.ok(from);
    const out = await s.feed(fixes);
    assert.ok(out.includes('processed'), out.join());
    assert.equal(s.store.instance('T1').status, 'planned');
    assert.deepEqual([s.store.instance('T2').status, s.store.instance('T2').vehicleId], ['completed', VEHICLE_2]);
    assert.ok(s.store.etaWrites > 0);
  });

  it('the wrong bus for five minutes or less: they go to the bus it is on now', async () => {
    const { s, fixes, changedAt } = await changed();
    s.store.leftBuses = [{ shiftId: 'shift-1', vehicleId: VEHICLE, from: plus(changedAt, -5), to: changedAt }];
    s.store.rows.shifts = s.store.rows.shifts.map((x) => ({ ...x, startedAt: plus(changedAt, -5) }));
    await s.engine.reloadShifts();
    const recent = fixes.filter((f) => f.t >= plus(changedAt, -5));
    assert.ok(recent.length > 0);
    await s.feed(recent, { latencyS: 300 });
    assert.equal(s.engine.withheld(VEHICLE), false);
    assert.equal(s.engine.metrics.positionsLateShift, 0);
  });

  it('not while another shift had the bus it has left', async () => {
    const { s, fixes, startedAt, changedAt } = await changed();
    s.store.rows.shifts.push({
      id: 'shift-2', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: 'PHONE-SATO', startedAt, plannedEndAt: null, vehicleActive: true,
    });
    await s.engine.reloadShifts();
    assert.ok((await s.feed(fixes, { latencyS: 3600 })).every((x) => x === 'outside_shift'));
    // Came only after the change: they count.
    s.store.rows.shifts = s.store.rows.shifts.map((x) => (x.id === 'shift-2' ? { ...x, startedAt: changedAt } : x));
    await s.engine.reloadShifts();
    assert.ok((await s.feed(fixes, { latencyS: 3600 })).every((x) => x === 'processed'));
    assert.equal(s.store.instance('T1').vehicleId, VEHICLE);
  });

  it('a change of bus known only from the snapshot counts too', async () => {
    const { s, fixes } = await changed();
    await s.restart();
    await s.feed(fixes, { latencyS: 3600 });
    assert.deepEqual([s.store.instance('T1').status, s.store.instance('T2').status], ['completed', 'planned']);
  });

  it('a trip whose window closed meanwhile: they are kept for its track, across ticks, and the open shift stays open', async () => {
    const { s, startedAt } = await changed();
    const start = s.tripStart('T1');
    // On Bus 1 with signal up to 1000 m, then slowly on without signal past the trip's window.
    const t = new Track(s.shape, new Date(start.getTime() - MIN));
    t.dwell(65).drive(EXAMPLE_M[2] - 2, 30).dwell(30).drive(1000, 30);
    const n = t.fixes.length;
    t.drive(EXAMPLE_M[6] - 2, 1.8);
    const fixes = t.fixes.map((f) => ({ ...f, deviceId: PHONE }));
    const changedAt = plus(fixes.at(-1)?.t ?? start, 5);
    const shift = { id: 'shift-1', operatorId: OPERATOR, deviceId: PHONE, startedAt, plannedEndAt: null, vehicleActive: true };
    s.store.leftBuses = [];
    s.store.rows.shifts = [{ ...shift, vehicleId: VEHICLE }];
    await s.engine.reloadShifts();
    await s.feed(fixes.slice(0, n));
    const window = plus(start, 16 + 30);
    await s.tickAt(plus(window, 1));
    assert.equal(s.store.instance('T1').status, 'completed');
    s.store.leftBuses = [{ shiftId: 'shift-1', vehicleId: VEHICLE, from: startedAt, to: changedAt }];
    s.store.rows.shifts = [{ ...shift, vehicleId: VEHICLE_2, vehicleSince: changedAt }];
    s.clock.set(changedAt);
    await s.engine.reloadShifts();
    await s.feed(fixes.slice(n), { latencyS: 7200, tickEveryS: 60 });
    const kept = s.store.latePositions;
    assert.ok(kept.length > 10 && kept.every((r) => r.vehicleId === VEHICLE && r.shiftId === 'shift-1' && r.fixTime > window), String(kept.length));
    assert.deepEqual(s.store.movedEnds, []);
  });

  it('an open shift is not ended as idle because its phone still sends positions of the bus before', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T0', serviceDate: '2026-11-29', start: '07:30' }]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: true }));
    await s.restart();
    const startedAt = new Date('2026-11-30T00:00:00Z');
    const changedAt = plus(startedAt, 180);
    s.clock.set(changedAt);
    s.store.leftBuses = [{ shiftId: 'shift-1', vehicleId: VEHICLE, from: startedAt, to: changedAt }];
    s.store.rows.shifts = [{ id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE_2, deviceId: PHONE, startedAt, vehicleSince: changedAt, plannedEndAt: null, vehicleActive: true }];
    await s.engine.reloadShifts();
    await s.feed([{ t: plus(startedAt, 60), xy: { x: 0, y: 0 }, speedKmh: 0, deviceId: PHONE }], { latencyS: 120 * 60 });
    await s.tickAt(plus(changedAt, 1));
    assert.deepEqual(s.store.endedShifts, []);
    await s.tickAt(plus(changedAt, 120));
    assert.equal(s.store.endedShifts.length, 1, 'two hours after it came to the bus');
  });

  it('a newer position from the old bus wins, as for every position', async () => {
    const { s, fixes, changedAt } = await changed();
    s.store.rows.shifts.push({
      id: 'shift-2', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: 'PHONE-SATO', startedAt: changedAt, plannedEndAt: null, vehicleActive: true,
    });
    await s.engine.reloadShifts();
    await s.feed([{ t: plus(changedAt, 1), xy: { x: 0, y: 0 }, speedKmh: 0, deviceId: 'PHONE-SATO' }]);
    assert.ok((await s.feed(fixes, { latencyS: 3600 })).every((x) => x === 'duplicate'));
    assert.equal(s.store.instance('T2').status, 'planned', 'nor do they go to the new bus');
  });

  it('a change of bus that comes while the shifts are loaded is not missed', async () => {
    const { s, fixes } = await changed();
    const left = s.store.leftBuses;
    s.store.leftBuses = [];
    const load = s.store.loadShifts.bind(s.store);
    s.store.loadShifts = async () => {
      const rows = await load();
      await new Promise((done) => { setImmediate(done); });
      s.store.leftBuses = left;
      return rows;
    };
    await s.engine.reloadShifts();
    assert.ok((await s.feed(fixes, { latencyS: 3600 })).every((x) => x === 'processed'));
    assert.equal(s.store.instance('T1').status, 'completed');
  });

  it('positions held while two shifts shared the bus are history once their shift has left it', async () => {
    const { s, fixes, startedAt, changedAt } = await changed();
    const mine = { id: 'shift-1', operatorId: OPERATOR, deviceId: PHONE, startedAt, plannedEndAt: null, vehicleActive: true };
    const other = { ...mine, id: 'shift-2', vehicleId: VEHICLE, deviceId: 'PHONE-SATO', startedAt: plus(changedAt, -1) };
    s.store.leftBuses = [];
    s.store.rows.shifts = [{ ...mine, vehicleId: VEHICLE }, other];
    await s.engine.reloadShifts();
    assert.ok((await s.feed(fixes)).every((x) => x === 'held'));
    s.store.leftBuses = [{ shiftId: 'shift-1', vehicleId: VEHICLE, from: startedAt, to: changedAt }];
    s.store.rows.shifts = [{ ...mine, vehicleId: VEHICLE_2, vehicleSince: changedAt }, other];
    s.clock.set(changedAt);
    await s.engine.reloadShifts();
    await s.engine.tick();
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.equal(s.store.etaWrites, 0);
  });
});
