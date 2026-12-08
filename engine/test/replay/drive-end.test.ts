/**
 * A trip at its final stop whose drive ends there (server#235): the crew
 * end the drive with the bus parked at the last stop, the phone stops
 * sharing, and the bus is never seen leaving. The next tick completes the
 * trip instead of leaving it active until its window closes.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShiftRow } from '../../src/store/store.ts';
import { DEVICE, OPERATOR, Scenario, Track, VEHICLE } from './harness.ts';
import { EXAMPLE_M, exampleRoute } from './routes.ts';

const DATE = '2026-11-30';
const PHONE = 'PHONE-TANAKA';

async function setup(signIn: boolean): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
  if (signIn) {
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
    await s.restart();
  }
  return s;
}

function shiftOf(s: Scenario, o: Partial<ShiftRow> = {}): ShiftRow {
  return {
    id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE,
    startedAt: new Date(s.tripStart('T1').getTime() - 10 * 60_000), plannedEndAt: null, vehicleActive: true, ...o,
  };
}

/** The example run, but the bus stays parked at the final stop (no leaving). */
function parkedAtEnd(s: Scenario, deviceId: string): Track['fixes'] {
  const t = new Track(s.shape, new Date(s.tripStart('T1').getTime() - 60_000));
  t.dwell(65);
  for (const m of [EXAMPLE_M[2], EXAMPLE_M[3], EXAMPLE_M[4], EXAMPLE_M[5]]) t.drive(m - 2, 30).dwell(30);
  t.drive(EXAMPLE_M[6] - 2, 30).dwell(60);
  return t.fixes.map((f) => ({ ...f, deviceId }));
}

async function driveToEnd(s: Scenario, deviceId: string): Promise<Date> {
  const fixes = parkedAtEnd(s, deviceId);
  const outcomes = await s.feed(fixes);
  assert.ok(outcomes.every((o) => o === 'processed'), outcomes.join());
  const row = s.store.instance('T1');
  assert.equal(row.status, 'active');
  assert.equal(row.stopEvents.at(-1)?.state, 'arrived', 'parked at the final stop');
  const last = fixes.at(-1);
  assert.ok(last);
  return last.t;
}

const later = (t: Date, s: number): Date => new Date(t.getTime() + s * 1000);

describe('drive ended at the final stop (server#235)', () => {
  it('ending the drive there completes the trip at the next tick', async () => {
    const s = await setup(true);
    s.store.rows.shifts.push(shiftOf(s));
    await s.engine.reloadShifts();
    const lastFix = await driveToEnd(s, PHONE);

    await s.tickAt(later(lastFix, 30));
    assert.equal(s.store.instance('T1').status, 'active', 'the drive goes on: the trip waits for the bus to leave');

    s.store.rows.shifts = [];
    await s.engine.reloadShifts();
    await s.tickAt(later(lastFix, 60));
    const row = s.store.instance('T1');
    assert.equal(row.status, 'completed');
    assert.equal(row.stopEvents.at(-1)?.state, 'arrived');
  });

  it('a new drive started right after the old one ended still completes it', async () => {
    const s = await setup(true);
    s.store.rows.shifts.push(shiftOf(s));
    await s.engine.reloadShifts();
    const lastFix = await driveToEnd(s, PHONE);

    s.store.rows.shifts = [shiftOf(s, { id: 'shift-2', startedAt: later(lastFix, 20) })];
    await s.engine.reloadShifts();
    await s.tickAt(later(lastFix, 30));
    assert.equal(s.store.instance('T1').status, 'completed');
  });

  it('a position of the new drive before the tick does not keep it open', async () => {
    const s = await setup(true);
    s.store.rows.shifts.push(shiftOf(s));
    await s.engine.reloadShifts();
    const lastFix = await driveToEnd(s, PHONE);

    s.store.rows.shifts = [shiftOf(s, { id: 'shift-2', startedAt: later(lastFix, 20) })];
    await s.engine.reloadShifts();
    const [again] = parkedAtEnd(s, PHONE).slice(-1).map((f) => ({ ...f, t: later(lastFix, 25) }));
    assert.ok(again);
    assert.deepEqual(await s.feed([again]), ['processed']);
    await s.tickAt(later(lastFix, 30));
    assert.equal(s.store.instance('T1').status, 'completed');
  });

  it('after an engine restart, the arrival read back from the database counts', async () => {
    const s = await setup(true);
    s.store.rows.shifts.push(shiftOf(s));
    await s.engine.reloadShifts();
    const lastFix = await driveToEnd(s, PHONE);

    await s.restart();
    s.store.rows.shifts = [];
    await s.engine.reloadShifts();
    await s.tickAt(later(lastFix, 60));
    assert.equal(s.store.instance('T1').status, 'completed');
  });

  it('a bus without sign-in keeps waiting to leave the final stop', async () => {
    const s = await setup(false);
    const lastFix = await driveToEnd(s, DEVICE);
    await s.tickAt(later(lastFix, 60));
    assert.equal(s.store.instance('T1').status, 'active');
  });
});
