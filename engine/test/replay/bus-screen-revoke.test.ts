/**
 * A bus screen disconnected during a shift (server#274): the database
 * clears the open shift's tracking device (migration
 * 20270130100000_bus_screen_revoke_tracking.sql) and notifies the shift
 * reload. From then on the screen's device ID is unknown to the engine,
 * while the shift stays open and ends as any shift does; the driver's phone
 * tracks after taking the shift over.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShiftRow } from '../../src/store/store.ts';
import { OPERATOR, Scenario, Track, VEHICLE } from './harness.ts';
import { EXAMPLE_M, exampleRoute } from './routes.ts';

const DATE = '2026-11-30';
const SCREEN = `bps-${'5a'.repeat(16)}`;
const PHONE = `bpv-${'0d'.repeat(16)}`;

async function setup(): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
  s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
  await s.restart();
  return s;
}

function shiftOf(s: Scenario, o: Partial<ShiftRow> = {}): ShiftRow {
  return {
    id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: SCREEN,
    startedAt: new Date(s.tripStart('T1').getTime() - 10 * 60_000), plannedEndAt: null, vehicleActive: true, ...o,
  };
}

describe('bus screen disconnected during a shift (server#274)', () => {
  it('positions with the screen\'s ID are dropped once the shift reload sees it gone; the shift stays open', async () => {
    const s = await setup();
    s.store.rows.shifts.push(shiftOf(s));
    await s.engine.reloadShifts();

    const t = new Track(s.shape, new Date(s.tripStart('T1').getTime() - 60_000));
    t.dwell(65).drive(EXAMPLE_M[2] - 2, 30);
    const fixes = t.fixes.map((f) => ({ ...f, deviceId: SCREEN }));
    const half = Math.floor(fixes.length / 2);
    const before = await s.feed(fixes.slice(0, half));
    assert.ok(before.every((o) => o === 'processed'), before.join());

    // revoke_bus_screen: the open shift loses the screen's device.
    s.store.rows.shifts = [shiftOf(s, { deviceId: null })];
    await s.engine.reloadShifts();
    assert.equal(s.engine.vehicleForDevice(SCREEN), undefined);
    const after = await s.feed(fixes.slice(half));
    assert.ok(after.every((o) => o === 'unknown_device'), after.join());
    assert.deepEqual(s.engine.openShifts.map((x) => [x.id, x.deviceId]), [['shift-1', null]], 'the shift stays open, tracking nothing');

    // The driver's phone takes the shift over.
    s.store.rows.shifts = [shiftOf(s, { id: 'shift-2', deviceId: PHONE, startedAt: s.clock.now() })];
    await s.engine.reloadShifts();
    const t2 = new Track(s.shape, new Date(s.clock.now().getTime() + 1000));
    t2.dwell(10);
    const phone = await s.feed(t2.fixes.map((f) => ({ ...f, deviceId: PHONE })));
    assert.ok(phone.length > 0 && phone.every((o) => o === 'processed'), phone.join());
    assert.equal(s.engine.vehicleForDevice(SCREEN), undefined, 'the screen stays unknown');
  });
});
