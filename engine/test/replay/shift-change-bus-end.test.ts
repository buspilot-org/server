/**
 * Automatic end of a shift after "Change bus" (server#428): what happened on
 * the new bus before the shift came to it, in another driver's shift, does
 * not count for this shift. Replayed through positions, shift reloads and
 * ticks.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShiftRow } from '../../src/store/store.ts';
import { OPERATOR, Scenario, VEHICLE, VEHICLE_2 } from './harness.ts';
import { exampleRoute, exampleRun } from './routes.ts';

const D30 = '2026-11-30';
const D1 = '2026-12-01';
const TANAKA = 'PHONE-TANAKA';
const SATO = 'PHONE-SATO';
const jst = (day: string, time: string): Date => new Date(`${day}T${time}:00+09:00`);
const plus = (t: Date, min: number): Date => new Date(t.getTime() + min * 60_000);

/** Both buses need a sign-in; all trips are Bus 2's. Tanaka's shift is open on Bus 1. */
async function setup(trips: { id: string; serviceDate: string; start: string }[], startedAt: Date): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute(trips.map((t) => ({ ...t, vehicleId: VEHICLE_2 }))));
  s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: true }));
  await s.restart();
  s.store.rows.shifts = [shift({ id: 'tanaka', deviceId: TANAKA, startedAt })];
  await s.engine.reloadShifts();
  return s;
}

function shift(o: Pick<ShiftRow, 'id' | 'deviceId' | 'startedAt'> & Partial<ShiftRow>): ShiftRow {
  return { operatorId: OPERATOR, vehicleId: VEHICLE, plannedEndAt: null, vehicleActive: true, ...o };
}

/** The trip is driven with this phone; when it ended. */
async function drive(s: Scenario, tripId: string, deviceId: string): Promise<Date> {
  await s.feed(exampleRun(s, tripId).fixes.map((f) => ({ ...f, deviceId })));
  assert.equal(s.store.instance(tripId).status, 'completed');
  const endedAt = s.engine.trips.get(tripId)?.progress.endedAt;
  assert.ok(endedAt);
  return endedAt;
}

/** Sato drives the trip on Bus 2 in a shift of their own and ends it. */
async function satoDrives(s: Scenario, tripId: string): Promise<Date> {
  const others = s.store.rows.shifts;
  s.store.rows.shifts = [...others, shift({ id: 'sato', deviceId: SATO, vehicleId: VEHICLE_2, startedAt: plus(s.tripStart(tripId), -10) })];
  await s.engine.reloadShifts();
  const endedAt = await drive(s, tripId, SATO);
  s.store.rows.shifts = others;
  await s.engine.reloadShifts();
  return endedAt;
}

/** Tanaka uses "Change bus": from Bus 1 to Bus 2. */
async function changeBus(s: Scenario, at: Date): Promise<void> {
  s.store.leftBuses = s.store.rows.shifts.map((r) => ({ shiftId: r.id, vehicleId: r.vehicleId, from: r.startedAt, to: at }));
  s.store.rows.shifts = s.store.rows.shifts.map((r) => ({ ...r, vehicleId: VEHICLE_2, vehicleSince: at }));
  await s.engine.reloadShifts();
}

/** Tanaka's phone sends from the parked bus, then the engine checks. */
async function sendAndTick(s: Scenario, at: Date): Promise<void> {
  assert.deepEqual(await s.feed([{ t: at, xy: { x: 0, y: 5000 }, speedKmh: 0, deviceId: TANAKA }]), ['processed']);
  await s.tickAt(at);
}

describe('shifts: automatic end after "Change bus" (server#428)', () => {
  it('another driver\'s last trip on the new bus does not end the shift', async () => {
    const s = await setup([{ id: 'T1', serviceDate: D30, start: '10:30' }], jst(D30, '08:00'));
    const changedAt = plus(await satoDrives(s, 'T1'), 60);
    await changeBus(s, changedAt);
    for (const min of [1, 31, 90]) {
      await sendAndTick(s, plus(changedAt, min));
      assert.deepEqual(s.store.endedShifts, [], `${min} minutes after the change`);
    }
    // Forgotten without signal, it still ends.
    await s.tickAt(plus(changedAt, 90 + 120));
    assert.deepEqual(s.store.endedShifts.map((e) => e.id), ['tanaka']);
  });

  it('a trip driven on the new bus after the change ends it after the margin', async () => {
    const s = await setup([{ id: 'T1', serviceDate: D30, start: '10:30' }, { id: 'T2', serviceDate: D30, start: '13:00' }], jst(D30, '08:00'));
    await changeBus(s, plus(await satoDrives(s, 'T1'), 60));
    const endedAt = await drive(s, 'T2', TANAKA);
    await s.tickAt(plus(endedAt, 29));
    assert.deepEqual(s.store.endedShifts, []);
    await s.tickAt(plus(endedAt, 30));
    assert.deepEqual(s.store.endedShifts, [{ id: 'tanaka', at: plus(endedAt, 30) }]);
  });

  it('another driver\'s night trip on the new bus does not make it a night shift: the afternoon trip is left', async () => {
    const s = await setup([
      { id: 'T1', serviceDate: D30, start: '25:00' }, { id: 'T2', serviceDate: D1, start: '07:30' }, { id: 'T3', serviceDate: D1, start: '15:00' },
    ], jst(D1, '00:40'));
    await satoDrives(s, 'T1');
    await changeBus(s, jst(D1, '07:00'));
    const endedAt = await drive(s, 'T2', TANAKA);
    await s.tickAt(plus(endedAt, 31));
    assert.deepEqual(s.store.endedShifts, []);
  });

  it('a trip soon after the change is waited for, also on the next service day', async () => {
    const s = await setup([{ id: 'T1', serviceDate: D1, start: '02:45' }], jst(D30, '20:00'));
    await changeBus(s, jst(D1, '00:30'));
    await s.tickAt(jst(D1, '02:31'));
    assert.deepEqual(s.store.endedShifts, [], 'parked without signal before the trip');
  });

  it('a change before midnight does not make a forgotten evening shift wait for the morning', async () => {
    const s = await setup([{ id: 'T1', serviceDate: D1, start: '00:10' }, { id: 'T2', serviceDate: D1, start: '07:30' }], jst(D30, '18:00'));
    await changeBus(s, jst(D30, '22:00'));
    const endedAt = await drive(s, 'T1', TANAKA);
    await s.tickAt(plus(endedAt, 30));
    assert.deepEqual(s.store.endedShifts, [{ id: 'tanaka', at: plus(endedAt, 30) }]);
  });

  it('the wrong bus for a moment: the shift\'s own last trip still counts', async () => {
    const s = await setup([{ id: 'T1', serviceDate: D30, start: '10:30' }], jst(D30, '08:00'));
    await changeBus(s, jst(D30, '08:30'));
    const endedAt = await drive(s, 'T1', TANAKA);
    const back = plus(endedAt, 7);
    s.store.leftBuses.push({ shiftId: 'tanaka', vehicleId: VEHICLE_2, from: jst(D30, '08:30'), to: plus(endedAt, 5) },
      { shiftId: 'tanaka', vehicleId: VEHICLE, from: plus(endedAt, 5), to: back });
    s.store.rows.shifts = s.store.rows.shifts.map((r) => ({ ...r, vehicleSince: back }));
    await s.engine.reloadShifts();
    await sendAndTick(s, plus(endedAt, 29));
    assert.equal(s.store.endedShifts.length, 0);
    await sendAndTick(s, plus(endedAt, 30));
    assert.deepEqual(s.store.endedShifts, [{ id: 'tanaka', at: plus(endedAt, 30) }]);
  });
});
