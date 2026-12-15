import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OpenShift, ShiftContext } from '../../src/core/shifts.ts';
import { MAX_SHIFT_S, buildRouting, defaultShiftSettings, resolveDevice, shiftEndDue } from '../../src/core/shifts.ts';
import type { Vehicle } from '../../src/core/types.ts';

const T0 = new Date('2026-11-30T22:00:00Z'); // 07:00 JST
const min = (m: number): Date => new Date(T0.getTime() + m * 60_000);

const signIn: Vehicle = { id: 'bus-1', operatorId: 'op', deviceId: null, signInRequired: true };
const legacy: Vehicle = { id: 'bus-2', operatorId: 'op', deviceId: 'OLD-PHONE', signInRequired: true };
const tracker: Vehicle = { id: 'bus-3', operatorId: 'op', deviceId: 'TRACKER-3', signInRequired: false };
const shift = (o: Partial<OpenShift> = {}): OpenShift => ({
  id: 'shift-1', operatorId: 'op', vehicleId: 'bus-1', deviceId: 'PHONE-A', startedAt: T0, plannedEndAt: null, ...o,
});

describe('vehicle resolution: device → open shift → vehicle', () => {
  const routing = buildRouting([signIn, legacy, tracker], [shift()]);

  it('a phone in an open shift sends for the shift\'s vehicle', () => {
    const r = resolveDevice(routing, 'PHONE-A', min(5));
    assert.equal(r.kind, 'shift');
    assert.equal(r.vehicle.id, 'bus-1');
  });

  it('a position fixed before the shift started is not the shift\'s', () => {
    assert.equal(resolveDevice(routing, 'PHONE-A', min(-1)).kind, 'none');
    assert.equal(resolveDevice(routing, 'PHONE-A').kind, 'shift', 'without a fix time: the device is known');
  });

  it('an installed tracker (no sign-in) sends as its own vehicle', () => {
    const r = resolveDevice(routing, 'TRACKER-3', min(5));
    assert.equal(r.kind, 'fixed');
    assert.equal(r.vehicle.id, 'bus-3');
  });

  it('a vehicle that requires sign-in ignores its old device ID outside a shift', () => {
    assert.equal(resolveDevice(routing, 'OLD-PHONE', min(5)).kind, 'none');
  });

  it('unknown devices and phones without a shift are ignored', () => {
    assert.equal(resolveDevice(routing, 'PHONE-B', min(5)).kind, 'none');
  });

  it('an open shift wins over a vehicle\'s own device ID', () => {
    const r = resolveDevice(buildRouting([signIn, tracker], [shift({ deviceId: 'TRACKER-3' })]), 'TRACKER-3', min(5));
    assert.equal(r.kind === 'shift' ? r.vehicle.id : null, 'bus-1');
  });

  it('a shift on a vehicle that is not loaded (inactive) routes nothing', () => {
    const r = buildRouting([tracker], [shift()]);
    assert.equal(resolveDevice(r, 'PHONE-A', min(5)).kind, 'none');
    assert.equal(r.shiftsByDevice.size, 0);
  });

  it('a shift without a tracking phone routes nothing', () => {
    assert.equal(buildRouting([signIn], [shift({ deviceId: null })]).shiftsByDevice.size, 0);
  });
});

describe('automatic shift end', () => {
  const s = defaultShiftSettings; // 30 min margin, 120 min idle
  const ctx = (o: Partial<ShiftContext>): ShiftContext => ({
    now: min(60), lastSeenAt: min(59), tripRunning: false, lastTripEndedAt: null, tripLeftToday: false, ...o,
  });

  it('never while a trip runs', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(600), lastSeenAt: null, tripRunning: true }), s), null);
  });

  it('after the last trip plus the margin', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(89), lastSeenAt: min(88), lastTripEndedAt: min(60) }), s), null);
    assert.equal(shiftEndDue(shift(), ctx({ now: min(90), lastSeenAt: min(89), lastTripEndedAt: min(60) }), s), 'after_last_trip');
  });

  it('not while another trip of the vehicle is left today', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(200), lastSeenAt: min(199), lastTripEndedAt: min(60), tripLeftToday: true }), s), null);
  });

  it('a trip that ended before the shift started does not count', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(100), lastSeenAt: min(99), lastTripEndedAt: min(-10) }), s), null);
  });

  it('after the planned end plus the margin', () => {
    const planned = shift({ plannedEndAt: min(240) });
    assert.equal(shiftEndDue(planned, ctx({ now: min(269), lastSeenAt: min(268) }), s), null);
    assert.equal(shiftEndDue(planned, ctx({ now: min(270), lastSeenAt: min(269) }), s), 'planned_end');
  });

  it('without positions for the idle time, counted from the shift start at the earliest', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(119), lastSeenAt: null }), s), null);
    assert.equal(shiftEndDue(shift(), ctx({ now: min(120), lastSeenAt: null }), s), 'idle');
    assert.equal(shiftEndDue(shift(), ctx({ now: min(120), lastSeenAt: min(-600) }), s), 'idle', 'a fix from before the shift');
    assert.equal(shiftEndDue(shift(), ctx({ now: min(150), lastSeenAt: min(40) }), s), null);
    assert.equal(shiftEndDue(shift(), ctx({ now: min(600), lastSeenAt: min(40), tripLeftToday: true }), s), null, 'not while a trip is left (parked between runs)');
  });

  it('a shift whose bus screen was disconnected (no device any more) ends as any other (server#274)', () => {
    const bare = shift({ deviceId: null });
    assert.equal(shiftEndDue(bare, ctx({ now: min(119), lastSeenAt: min(10) }), s), null);
    assert.equal(shiftEndDue(bare, ctx({ now: min(130), lastSeenAt: min(10) }), s), 'idle');
    assert.equal(shiftEndDue(bare, ctx({ now: min(130), lastSeenAt: min(10), tripLeftToday: true }), s), null, 'kept while a trip is left');
    assert.equal(shiftEndDue(bare, ctx({ now: min(16 * 60), lastSeenAt: min(10), tripLeftToday: true }), s), 'too_long');
  });

  it('the operator\'s settings apply', () => {
    const quick = { endMarginS: 5 * 60, idleEndS: 20 * 60 };
    assert.equal(shiftEndDue(shift(), ctx({ now: min(65), lastSeenAt: min(64), lastTripEndedAt: min(60) }), quick), 'after_last_trip');
    assert.equal(shiftEndDue(shift(), ctx({ now: min(30), lastSeenAt: min(10) }), quick), 'idle');
  });

  it('a forgotten shift on a phone that keeps sending ends after the maximum', () => {
    const at = min(MAX_SHIFT_S / 60);
    assert.equal(shiftEndDue(shift(), ctx({ now: at, lastSeenAt: at }), s), 'too_long');
    assert.equal(shiftEndDue(shift(), ctx({ now: at, lastSeenAt: at, tripRunning: true }), s), null);
  });
});
