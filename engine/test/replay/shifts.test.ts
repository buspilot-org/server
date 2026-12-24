/**
 * Shifts (buspilot-org/server#27): a phone tracks for a vehicle only during
 * an open shift, and the shift ends by itself after the vehicle's last trip
 * plus the operator's margin. Replayed end to end through
 * Engine.handlePosition and ticks.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShiftRow } from '../../src/store/store.ts';
import { DEVICE, OPERATOR, Scenario, subscription, Track, VEHICLE, VEHICLE_2, type Fix } from './harness.ts';
import { EXAMPLE_M, exampleRoute, exampleRun } from './routes.ts';

const DATE = '2026-11-30';
const PHONE = 'PHONE-TANAKA';

/** Bus 1 requires sign-in (no device of its own); T1 07:30 is its only trip. */
async function setup(): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
  s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
  await s.restart();
  return s;
}

function shiftOf(s: Scenario, o: Partial<ShiftRow> = {}): ShiftRow {
  return {
    id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE,
    startedAt: new Date(s.tripStart('T1').getTime() - 10 * 60_000), plannedEndAt: null, vehicleActive: true, ...o,
  };
}

async function startShift(s: Scenario, o: Partial<ShiftRow> = {}): Promise<void> {
  s.store.rows.shifts.push(shiftOf(s, o));
  await s.engine.reloadShifts();
}

const phone = (fixes: ReturnType<typeof exampleRun>['fixes']) => fixes.map((f) => ({ ...f, deviceId: PHONE }));

describe('shifts: which phone tracks for which vehicle', () => {
  it('without a shift, the phone is ignored and the trip does not start', async () => {
    const s = await setup();
    const outcomes = await s.feed(phone(exampleRun(s, 'T1').fixes));
    assert.ok(outcomes.every((o) => o === 'unknown_device'));
    assert.equal(s.store.instance('T1').status, 'planned');
    assert.equal(s.engine.metrics.positionsUnknownDevice, outcomes.length);
  });

  it('the vehicle\'s old device ID no longer tracks once sign-in is required', async () => {
    const s = await setup();
    const outcomes = await s.feed(exampleRun(s, 'T1').fixes.map((f) => ({ ...f, deviceId: DEVICE })));
    assert.ok(outcomes.every((o) => o === 'unknown_device'));
  });

  it('during a shift, the phone\'s positions run the vehicle\'s trip', async () => {
    const s = await setup();
    await startShift(s);
    const outcomes = await s.feed(phone(exampleRun(s, 'T1').fixes));
    assert.ok(outcomes.every((o) => o === 'processed'), outcomes.join());
    const row = s.store.instance('T1');
    assert.equal(row.status, 'completed');
    assert.equal(row.vehicleId, VEHICLE);
  });

  it('positions fixed before the shift started are dropped', async () => {
    const s = await setup();
    await startShift(s, { startedAt: s.tripStart('T1') });
    const outcomes = await s.feed(phone(exampleRun(s, 'T1').fixes));
    const before = outcomes.filter((o) => o === 'outside_shift').length;
    assert.ok(before > 0);
    assert.equal(s.engine.metrics.positionsOutsideShift, before);
    assert.ok(outcomes.slice(before).every((o) => o === 'processed'));
  });

  it('the shift\'s vehicle follows the shift: the same phone on Bus 2', async () => {
    const s = await setup();
    await startShift(s, { vehicleId: VEHICLE_2 });
    const outcomes = await s.feed(phone(exampleRun(s, 'T1').fixes));
    assert.ok(outcomes.every((o) => o === 'processed'));
    assert.equal(s.engine.vehicleForDevice(PHONE)?.id, VEHICLE_2);
    assert.notEqual(s.store.instance('T1').vehicleId, VEHICLE, 'Bus 1 sent nothing');
  });
});

describe('shifts: automatic end', () => {
  it('ends after the last trip plus the margin; the phone stops tracking', async () => {
    const s = await setup();
    await startShift(s);
    await s.feed(phone(exampleRun(s, 'T1').fixes));
    const endedAt = s.engine.trips.get('T1')?.progress.endedAt;
    assert.ok(endedAt);
    await s.tickAt(new Date(endedAt.getTime() + 29 * 60_000));
    assert.deepEqual(s.store.endedShifts, []);
    const due = new Date(endedAt.getTime() + 30 * 60_000);
    await s.tickAt(due);
    assert.deepEqual(s.store.endedShifts, [{ id: 'shift-1', at: due }]);
    assert.equal(s.engine.metrics.shiftsEndedAutomatically, 1);
    assert.equal(s.engine.vehicleForDevice(PHONE), undefined);
    const after = await s.feed([{ t: new Date(due.getTime() + 60_000), xy: { x: 0, y: 0 }, speedKmh: 0, deviceId: PHONE }]);
    assert.deepEqual(after, ['unknown_device']);
  });

  it('stays open while a trip is left that day, also one any vehicle may run, even without positions', async () => {
    const s = await Scenario.create(exampleRoute([
      { id: 'T1', serviceDate: DATE, start: '07:30' },
      { id: 'T2', serviceDate: DATE, start: '15:00', vehicleId: null },
    ]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
    await s.restart();
    await startShift(s);
    await s.feed(phone(exampleRun(s, 'T1').fixes));
    const endedAt = s.engine.trips.get('T1')?.progress.endedAt;
    assert.ok(endedAt);
    await s.tickAt(new Date(endedAt.getTime() + 180 * 60_000));
    assert.deepEqual(s.store.endedShifts, [], 'the afternoon trip T2 is left');
  });

  describe('past midnight (server#373)', () => {
    /** T1 (23:50) is driven; T2 comes later. */
    async function night(t2: { serviceDate: string; start: string }, t1 = '23:50'): Promise<{ s: Scenario; endedAt: Date }> {
      const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: t1 }, { id: 'T2', ...t2 }]));
      s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
      await s.restart();
      await startShift(s);
      await s.feed(phone(exampleRun(s, 'T1').fixes));
      const endedAt = s.engine.trips.get('T1')?.progress.endedAt;
      assert.ok(endedAt);
      return { s, endedAt };
    }

    it('23:50 and 25:00: the shift stays open and runs both trips', async () => {
      const { s, endedAt } = await night({ serviceDate: DATE, start: '25:00' });
      await s.tickAt(new Date(endedAt.getTime() + 31 * 60_000));
      assert.deepEqual(s.store.endedShifts, []);
      await s.feed(phone(exampleRun(s, 'T2').fixes));
      assert.equal(s.store.instance('T2').status, 'completed');
      const t2End = s.engine.trips.get('T2')?.progress.endedAt;
      assert.ok(t2End);
      await s.tickAt(new Date(t2End.getTime() + 30 * 60_000));
      assert.equal(s.store.endedShifts.length, 1, 'and ends after the second');
    });

    it('22:50 and 00:10 of the next service day: the shift stays open over midnight and runs both trips', async () => {
      const { s, endedAt } = await night({ serviceDate: '2026-12-01', start: '00:10' }, '22:50');
      assert.ok(endedAt.getTime() + 31 * 60_000 < new Date('2026-11-30T15:00:00Z').getTime(), 'the margin passes before midnight');
      await s.tickAt(new Date(endedAt.getTime() + 31 * 60_000));
      assert.deepEqual(s.store.endedShifts, []);
      await s.feed(phone(exampleRun(s, 'T2').fixes));
      assert.equal(s.store.instance('T2').status, 'completed');
    });

    it('a shift started at 00:40 for the 25:00 trip and forgotten ends after it', async () => {
      const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '25:00' }, { id: 'T2', serviceDate: '2026-12-01', start: '07:30' }]));
      s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
      await s.restart();
      await startShift(s, { startedAt: new Date(s.tripStart('T1').getTime() - 20 * 60_000) });
      await s.feed(phone(exampleRun(s, 'T1').fixes));
      const endedAt = s.engine.trips.get('T1')?.progress.endedAt;
      assert.ok(endedAt);
      const due = new Date(endedAt.getTime() + 30 * 60_000);
      await s.tickAt(due);
      assert.deepEqual(s.store.endedShifts, [{ id: 'shift-1', at: due }]);
    });

    it('a forgotten shift does not wait for the morning\'s first trip', async () => {
      const { s, endedAt } = await night({ serviceDate: '2026-12-01', start: '07:30' });
      const due = new Date(endedAt.getTime() + 30 * 60_000);
      await s.tickAt(due);
      assert.deepEqual(s.store.endedShifts, [{ id: 'shift-1', at: due }]);
    });
  });

  it('ends without positions for the idle time once no trip is left', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: '2026-11-29', start: '07:30' }]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
    await s.restart();
    const startedAt = new Date('2026-11-30T00:00:00Z'); // 09:00 JST, T1 was yesterday
    await startShift(s, { startedAt });
    await s.tickAt(new Date(startedAt.getTime() + 119 * 60_000));
    assert.deepEqual(s.store.endedShifts, []);
    await s.tickAt(new Date(startedAt.getTime() + 120 * 60_000));
    assert.equal(s.store.endedShifts.length, 1);
  });

  it('a shift on a vehicle created after the last snapshot tracks at once (full reload)', async () => {
    const s = await setup();
    s.store.rows.vehicles.push({ id: 'veh-new', operatorId: OPERATOR, deviceId: null, signInRequired: true, lastFixAt: null, phase: null });
    await startShift(s, { vehicleId: 'veh-new' });
    assert.equal(s.engine.vehicleForDevice(PHONE)?.id, 'veh-new');
  });

  it('a shift ended elsewhere (end_shift) stops tracking at the next shift reload', async () => {
    const s = await setup();
    await startShift(s);
    s.store.rows.shifts = [];
    await s.engine.reloadShifts();
    assert.equal(s.engine.vehicleForDevice(PHONE), undefined);
  });

  it('an older snapshot does not bring back a shift a newer shift reload ended', async () => {
    const s = await setup();
    await startShift(s);
    const stale = await s.store.loadSnapshot();
    const real = s.store.loadSnapshot.bind(s.store);
    let release!: () => void;
    s.store.loadSnapshot = () => new Promise((resolve) => { release = () => { resolve(stale); }; });
    const reload = s.engine.reload();
    s.store.rows.shifts = [];
    await s.engine.reloadShifts();
    release();
    await reload;
    s.store.loadSnapshot = real;
    assert.equal(s.engine.vehicleForDevice(PHONE), undefined);
  });
});

describe('shifts: a bus phone connected or replaced in Office (server#50)', () => {
  const OLD = 'bpv-00000000000000000000000000000001';
  const NEW = 'bpv-00000000000000000000000000000002';

  /** Bus 1 without sign-in, sending as its own phone OLD. */
  async function fixedPhone(): Promise<Scenario> {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: OLD, signInRequired: false } : v));
    await s.restart();
    return s;
  }

  it('a new phone ID tracks at the next shift reload (the change notification), not after the snapshot reload', async () => {
    const s = await fixedPhone();
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: NEW } : v));
    assert.equal(s.engine.vehicleForDevice(NEW), undefined, 'not before the reload');
    await s.engine.reloadShifts();
    assert.equal(s.engine.vehicleForDevice(NEW)?.id, VEHICLE);
    assert.equal(s.engine.vehicleForDevice(OLD), undefined, 'the replaced phone stops');
  });

  it('a phone ID on a vehicle that had none tracks at the next shift reload', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE_2 ? { ...v, deviceId: null, signInRequired: false } : v));
    await s.restart();
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE_2 ? { ...v, deviceId: NEW } : v));
    await s.engine.reloadShifts();
    assert.equal(s.engine.vehicleForDevice(NEW)?.id, VEHICLE_2);
  });

  it('switching sign-in off lets the vehicle\'s own phone track at the next shift reload', async () => {
    const s = await fixedPhone();
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, signInRequired: true } : v));
    await s.engine.reloadShifts();
    assert.equal(s.engine.vehicleForDevice(OLD), undefined, 'sign-in required: the own phone is ignored');
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, signInRequired: false } : v));
    await s.engine.reloadShifts();
    assert.equal(s.engine.vehicleForDevice(OLD)?.id, VEHICLE);
  });

  it('a vehicle deactivated elsewhere stops tracking at the next shift reload', async () => {
    const s = await fixedPhone();
    s.store.rows.vehicles = s.store.rows.vehicles.filter((v) => v.id !== VEHICLE);
    await s.engine.reloadShifts();
    assert.equal(s.engine.vehicleForDevice(OLD), undefined);
  });

  it('a reload asked for while an older one runs runs again, so the older snapshot does not win', async () => {
    const s = await fixedPhone();
    const stale = await s.store.loadSnapshot();
    const real = s.store.loadSnapshot.bind(s.store);
    let release!: () => void;
    let first = true;
    s.store.loadSnapshot = (...args) => {
      if (!first) return real(...args);
      first = false;
      return new Promise((resolve) => { release = () => { resolve(stale); }; });
    };
    const timer = s.engine.reload(); // read before the phone was replaced
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: NEW } : v));
    const notified = s.engine.reloadShifts();
    release();
    await Promise.all([timer, notified]);
    assert.equal(s.engine.vehicleForDevice(NEW)?.id, VEHICLE);
    assert.equal(s.engine.vehicleForDevice(OLD), undefined);
  });

  it('when the snapshot fails, the shifts of the same reload still take effect', async () => {
    const s = await fixedPhone();
    s.store.rows.vehicles.push({ id: 'veh-new', operatorId: OPERATOR, deviceId: null, signInRequired: true, lastFixAt: null, phase: null });
    s.store.rows.shifts.push({
      id: 'shift-x', operatorId: OPERATOR, vehicleId: VEHICLE_2, deviceId: 'PHONE-SATO-0000000001', startedAt: new Date(0), plannedEndAt: null, vehicleActive: true,
    });
    s.store.loadSnapshot = () => Promise.reject(new Error('timeout'));
    await assert.rejects(s.engine.reloadShifts(), /timeout/);
    assert.equal(s.engine.vehicleForDevice('PHONE-SATO-0000000001')?.id, VEHICLE_2);
  });

  it('without a device change, a shift reload does not reload the snapshot', async () => {
    const s = await fixedPhone();
    let snapshots = 0;
    const real = s.store.loadSnapshot.bind(s.store);
    s.store.loadSnapshot = (...args) => { snapshots++; return real(...args); };
    await s.engine.reloadShifts();
    assert.equal(snapshots, 0);
    assert.equal(s.engine.vehicleForDevice(OLD)?.id, VEHICLE);
  });
});

describe('shifts: late positions after the shift ended (server#348)', () => {
  /** The driver ended the shift without signal at `endedAt`; the phone sends its positions afterwards. */
  async function endedOffline(s: Scenario, endedAt: Date): Promise<void> {
    s.store.endedShiftRows.push({ id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE, startedAt: shiftOf(s).startedAt, endedAt });
    s.store.rows.shifts = [];
    await s.engine.reloadShifts();
  }

  it('positions fixed during the shift run the trip when they arrive after its end', async () => {
    const s = await setup();
    const fixes = phone(exampleRun(s, 'T1').fixes);
    const last = fixes[fixes.length - 1];
    assert.ok(last);
    s.clock.set(new Date(last.t.getTime() + 60 * 60_000));
    await endedOffline(s, new Date(last.t.getTime() + 5 * 60_000));
    const outcomes = await s.feed(fixes, { latencyS: 3600 });
    assert.ok(outcomes.every((o) => o === 'processed'), outcomes.join());
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.equal(s.engine.metrics.positionsLateShift, fixes.length);
    assert.equal(s.engine.vehicleForDevice(PHONE), undefined, 'the phone no longer tracks');
  });

  it('positions fixed after the end are not the shift\'s', async () => {
    const s = await setup();
    const endedAt = s.tripStart('T1');
    await endedOffline(s, endedAt);
    const after = await s.feed([{ t: new Date(endedAt.getTime() + 60_000), xy: { x: 0, y: 0 }, speedKmh: 0, deviceId: PHONE }]);
    assert.deepEqual(after, ['unknown_device']);
  });

  it('a shift the engine ended takes its phone\'s late positions too', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: '2026-11-29', start: '07:30' }]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
    await s.restart();
    const startedAt = new Date('2026-11-30T00:00:00Z');
    await startShift(s, { startedAt });
    await s.tickAt(new Date(startedAt.getTime() + 120 * 60_000));
    assert.equal(s.store.endedShifts.length, 1, 'ended without positions');
    const late = await s.feed([{ t: new Date(startedAt.getTime() + 30 * 60_000), xy: { x: 0, y: 0 }, speedKmh: 0, deviceId: PHONE }], { latencyS: 6000 });
    assert.deepEqual(late, ['processed']);
    assert.equal(s.engine.metrics.positionsLateShift, 1);
  });
});

describe('shifts: positions after the engine ended the shift by itself (server#374)', () => {
  /** Without signal from `lostAt` on, the bus is slow: 1,600 m at 08:00, the final stop long after the trip's window (08:16). */
  async function lateDrive(): Promise<{ s: Scenario; before: Fix[]; after: Fix[]; end: Date; finalAt: Date }> {
    const s = await setup();
    await startShift(s);
    const start = s.tripStart('T1');
    const t = new Track(s.shape, new Date(start.getTime() - 60_000));
    t.dwell(65).drive(EXAMPLE_M[2] - 2, 30).dwell(30).drive(1000, 30);
    const before = phone(t.fixes.slice());
    const n = t.fixes.length;
    t.drive(EXAMPLE_M[6] - 2, 1.8);
    const finalAt = t.time;
    t.dwell(120).goTo({ x: 4000, y: 600 }, 20);
    const after = phone(t.fixes.slice(n));
    await s.feed(before);
    // The trip's window closes, then the shift ends by itself 30 minutes later.
    await s.tickAt(new Date(start.getTime() + 47 * 60_000));
    assert.equal(s.store.instance('T1').status, 'completed');
    const end = new Date(start.getTime() + 80 * 60_000);
    await s.tickAt(end);
    assert.deepEqual(s.store.endedShifts.map((e) => e.at), [end]);
    return { s, before, after, end, finalAt };
  }

  it('are kept while the bus is on its trip, and the shift ends where they end', async () => {
    const { s, after, end, finalAt } = await lateDrive();
    assert.ok(finalAt > new Date(end.getTime() + 10 * 60_000), 'the trip went on after the shift\'s end');
    const trip = structuredClone(s.store.instance('T1'));
    const sent = s.sender.sent.length;
    s.clock.set(new Date(finalAt.getTime() + 3600_000));
    const outcomes = await s.feed(after, { latencyS: 3600, tickEveryS: 60 });
    const window = new Date(s.tripStart('T1').getTime() + (960 + 1800) * 1000);
    const keptAfter = s.store.latePositions.map((r) => r.fixTime);
    assert.ok(keptAfter.length > 100);
    assert.ok(keptAfter.every((t) => t > window), 'inside the window they are kept as before');
    const last = keptAfter.at(-1);
    assert.ok(last && Math.abs(last.getTime() - finalAt.getTime()) < 120_000, 'up to the final stop, not beyond');
    assert.equal(s.store.endedShiftRows[0]?.endedAt.getTime(), last.getTime(), 'the shift ended there');
    assert.ok(s.store.movedEnds.length < 20, `few writes: ${s.store.movedEnds.length}`);
    assert.deepEqual(s.store.latePositions.map((r) => [r.phase, r.tripInstanceId, r.shiftId]).filter((x) => x.join() !== 'on_trip,T1,shift-1'), []);
    assert.equal(outcomes.at(-1), 'unknown_device', 'the way to the depot is not the trip');
    assert.deepEqual(s.store.instance('T1'), trip, 'the trip itself stays as it ended');
    assert.equal(s.sender.sent.length, sent, 'no alerts');
  });

  it('are kept for the track up to the driver\'s own later end, if that arrives first', async () => {
    const { s, after, end, finalAt } = await lateDrive();
    const own = new Date(finalAt.getTime() - 5 * 60_000);
    assert.ok(own > end);
    s.store.endedShiftRows = s.store.endedShiftRows.map((e) => ({ ...e, endedAt: own, automatic: false }));
    await s.engine.reloadShifts();
    const trip = structuredClone(s.store.instance('T1'));
    const sent = s.sender.sent.length;
    s.clock.set(new Date(finalAt.getTime() + 3600_000));
    await s.feed(after, { latencyS: 3600, tickEveryS: 60 });
    const last = s.store.latePositions.at(-1)?.fixTime;
    assert.ok(last && last > end && last <= own && own.getTime() - last.getTime() < 120_000, 'up to the driver\'s end');
    assert.deepEqual(s.store.movedEnds, [], 'the driver\'s end stays');
    assert.deepEqual(s.store.instance('T1'), trip);
    assert.equal(s.sender.sent.length, sent);
  });

  it('from before an ordinary end by hand are kept for the track too, once the trip\'s window had closed', async () => {
    const s = await setup();
    await startShift(s);
    const start = s.tripStart('T1');
    const t = new Track(s.shape, new Date(start.getTime() - 60_000));
    t.dwell(65).drive(EXAMPLE_M[2] - 2, 30).dwell(30).drive(1000, 30);
    await s.feed(phone(t.fixes.slice()));
    const n = t.fixes.length;
    t.drive(EXAMPLE_M[6] - 2, 1.8);
    const window = new Date(start.getTime() + (960 + 1800) * 1000);
    await s.tickAt(new Date(start.getTime() + 47 * 60_000));
    assert.equal(s.store.instance('T1').status, 'completed');
    const own = new Date(start.getTime() + 60 * 60_000);
    const [open] = s.store.rows.shifts;
    assert.ok(open?.deviceId);
    s.store.rows.shifts = [];
    s.store.endedShiftRows.push({ id: open.id, operatorId: open.operatorId, vehicleId: open.vehicleId, deviceId: open.deviceId, startedAt: open.startedAt, endedAt: own });
    await s.engine.reloadShifts();
    const sent = s.sender.sent.length;
    await s.feed(phone(t.fixes.slice(n)), { latencyS: 7200 });
    const kept = s.store.latePositions.map((r) => r.fixTime);
    assert.ok(kept.length > 10 && kept.every((x) => x > window && x <= own));
    assert.deepEqual(s.store.movedEnds, []);
    assert.equal(s.sender.sent.length, sent);
  });

  it('are not kept if the bus was parked, nor once it left the route', async () => {
    const { s, end } = await lateDrive();
    const at = (min: number) => new Date(end.getTime() + min * 60_000);
    const parked = Array.from({ length: 40 }, (_, i) => ({ t: at(1 + i), xy: { x: 998, y: 0 }, speedKmh: 0, deviceId: PHONE }));
    const out = await s.feed(parked, { latencyS: 7200 });
    assert.ok(out.every((o) => o === 'unknown_device'), out.join());
    const home = Array.from({ length: 40 }, (_, i) => ({ t: at(50 + i), xy: { x: 998, y: 300 + i * 100 }, speedKmh: 30, deviceId: PHONE }));
    assert.ok((await s.feed(home, { latencyS: 7200 })).every((o) => o === 'unknown_device'));
    assert.deepEqual(s.store.movedEnds, []);
    assert.deepEqual(s.store.latePositions, []);
  });

  it('are not kept if the driver ended the shift, or another shift had the bus then', async () => {
    const a = await lateDrive();
    a.s.store.endedShiftRows = a.s.store.endedShiftRows.map((e) => ({ ...e, automatic: false }));
    await a.s.engine.reloadShifts();
    const late = (x: typeof a) => x.after.filter((f) => f.t > x.end);
    assert.ok((await a.s.feed(late(a), { latencyS: 3600 })).every((o) => o === 'unknown_device'));
    assert.deepEqual(a.s.store.movedEnds, []);
    const b = await lateDrive();
    await startShift(b.s, { id: 'shift-2', deviceId: 'PHONE-SATO', startedAt: b.end });
    assert.ok((await b.s.feed(late(b), { latencyS: 3600 })).every((o) => o === 'unknown_device'));
    assert.deepEqual(b.s.store.movedEnds, []);
  });

  it('are not kept from the time another shift had the bus, also if that shift is on another bus now (server#420)', async () => {
    const at = (end: Date, min: number) => new Date(end.getTime() + min * 60_000);
    const run = async (from: number, to: number) => {
      const { s, after, end } = await lateDrive();
      const [left, gone] = [at(end, from), at(end, to)];
      s.store.leftBuses.push({ shiftId: 'shift-2', vehicleId: VEHICLE, from: left, to: gone });
      await startShift(s, { id: 'shift-2', deviceId: 'PHONE-SATO', vehicleId: VEHICLE_2, startedAt: left, vehicleSince: gone });
      const during = after.filter((f) => f.t > left && f.t < gone);
      assert.ok(during.length > 0);
      await s.feed(after.filter((f) => f.t <= left), { latencyS: 7200 });
      const out = await s.feed(during, { latencyS: 7200 });
      return { s, out, left, later: await s.feed(after.filter((f) => f.t >= gone), { latencyS: 7200 }) };
    };
    const long = await run(2, 9);
    assert.ok(long.out.every((o) => o === 'unknown_device'), long.out.join());
    assert.ok(long.later.length > 0 && long.later.every((o) => o === 'unknown_device'), 'nor once it has left');
    assert.ok(long.s.store.latePositions.every((r) => r.fixTime <= long.left));
    await long.s.engine.tick();
    assert.ok(long.s.store.movedEnds.length > 0 && long.s.store.movedEnds.every((e) => e.at <= long.left));
    // The wrong bus for a moment: the late positions still count.
    const short = await run(2, 7);
    assert.ok(short.out.some((o) => o === 'processed'), short.out.join());
    assert.ok(short.s.store.latePositions.some((r) => r.fixTime > short.left));
  });

  it('a failed write is sent again and loses nothing; a restart goes on', async () => {
    const { s, after, finalAt } = await lateDrive();
    const cut = after.findIndex((f) => f.t.getTime() > finalAt.getTime() - 15 * 60_000);
    await s.feed(after.slice(0, cut), { latencyS: 3600 });
    s.store.failNext = 1;
    let next = cut;
    let failed = 0;
    for (; next < cut + 4; next++) {
      const f = after[next];
      assert.ok(f);
      await s.feed([f], { latencyS: 3600 }).catch(async () => { failed++; await s.feed([f], { latencyS: 3600 }); });
    }
    assert.equal(failed, 1);
    await s.restart();
    await s.engine.reloadShifts();
    await s.feed(after.slice(next), { latencyS: 3600 });
    const last = s.store.latePositions.at(-1)?.fixTime;
    assert.ok(last && Math.abs(last.getTime() - finalAt.getTime()) < 120_000);
    assert.equal(s.store.endedShiftRows[0]?.endedAt.getTime(), last.getTime());
  });

  it('a trip sent in late is not closed half way by the tick', async () => {
    const s = await setup();
    await startShift(s);
    const fixes = phone(exampleRun(s, 'T1').fixes);
    await s.feed(fixes, { latencyS: 3600, tickEveryS: 30 });
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.equal(s.state('T1', 6), 'departed');
  });
});

describe('shifts: late positions never look live', () => {
  it('no arrival times and no alerts, even if they arrive within seconds of the end', async () => {
    const s = await setup();
    s.store.subscriptions = [subscription('f1', 3)];
    await s.alerts.reloadSubscriptions();
    const fixes = phone(exampleRun(s, 'T1').fixes);
    const last = fixes.at(-1);
    assert.ok(last);
    s.store.endedShiftRows.push({ id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE, startedAt: shiftOf(s).startedAt, endedAt: last.t });
    await s.engine.reloadShifts();
    await s.feed(fixes);
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.equal(s.store.etaWrites, 0);
    assert.deepEqual(s.sender.kinds(), []);
  });
});
