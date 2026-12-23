import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EndedShift, OpenShift, ShiftContext } from '../../src/core/shifts.ts';
import { ENDED_SHIFT_LATE_S, MAX_SHIFT_S, buildRouting, defaultShiftSettings, resolveDevice, shiftEndDue, tripLeftForShift } from '../../src/core/shifts.ts';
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

describe('vehicle resolution: late positions of a shift that ended (server#348)', () => {
  // The phone had no signal: the driver ended the shift at min(60), its positions arrive later.
  const ended = (o: Partial<EndedShift> = {}): EndedShift => ({
    id: 'shift-0', operatorId: 'op', vehicleId: 'bus-1', deviceId: 'PHONE-A', startedAt: T0, endedAt: min(60), ...o,
  });

  it('a position fixed during the ended shift is still the shift\'s', () => {
    const r = resolveDevice(buildRouting([signIn], [], [ended()], min(90)), 'PHONE-A', min(30));
    assert.equal(r.kind === 'ended_shift' ? `${r.vehicle.id}/${r.shift.id}` : r.kind, 'bus-1/shift-0');
  });

  it('one fixed after the end or before the start is not', () => {
    const routing = buildRouting([signIn], [], [ended()], min(90));
    assert.equal(resolveDevice(routing, 'PHONE-A', min(61)).kind, 'none');
    assert.equal(resolveDevice(routing, 'PHONE-A', min(-1)).kind, 'none');
    assert.equal(resolveDevice(routing, 'PHONE-A').kind, 'none', 'without a fix time the phone is not tracking');
  });

  it('only for a day after the end', () => {
    const late = (m: number) => resolveDevice(buildRouting([signIn], [], [ended()], min(60 + m)), 'PHONE-A', min(30)).kind;
    assert.equal(late(ENDED_SHIFT_LATE_S / 60 - 1), 'ended_shift');
    assert.equal(late(ENDED_SHIFT_LATE_S / 60), 'none');
  });

  it('the next shift on the same phone wins from its start; earlier fixes go to the ended one', () => {
    const routing = buildRouting([signIn, legacy], [shift({ id: 'shift-1', vehicleId: 'bus-2', startedAt: min(70) })], [ended()], min(90));
    const next = resolveDevice(routing, 'PHONE-A', min(75));
    assert.equal(next.kind === 'shift' ? next.vehicle.id : null, 'bus-2');
    const earlier = resolveDevice(routing, 'PHONE-A', min(30));
    assert.equal(earlier.kind === 'ended_shift' ? earlier.vehicle.id : null, 'bus-1');
    assert.equal(resolveDevice(routing, 'PHONE-A', min(65)).kind, 'none', 'between the two shifts');
  });

  it('a vehicle that is not loaded (inactive) routes nothing', () => {
    assert.equal(resolveDevice(buildRouting([tracker], [], [ended()], min(90)), 'PHONE-A', min(30)).kind, 'none');
  });
});

describe('automatic shift end', () => {
  const s = defaultShiftSettings; // 30 min margin, 120 min idle
  const ctx = (o: Partial<ShiftContext>): ShiftContext => ({
    now: min(60), lastSeenAt: min(59), tripRunning: false, lastTripEndedAt: null, tripLeft: false, ...o,
  });

  it('never while a trip runs', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(600), lastSeenAt: null, tripRunning: true }), s), null);
  });

  it('after the last trip plus the margin', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(89), lastSeenAt: min(88), lastTripEndedAt: min(60) }), s), null);
    assert.equal(shiftEndDue(shift(), ctx({ now: min(90), lastSeenAt: min(89), lastTripEndedAt: min(60) }), s), 'after_last_trip');
  });

  it('not while another trip of the vehicle is left today', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(200), lastSeenAt: min(199), lastTripEndedAt: min(60), tripLeft: true }), s), null);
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
    assert.equal(shiftEndDue(shift(), ctx({ now: min(600), lastSeenAt: min(40), tripLeft: true }), s), null, 'not while a trip is left (parked between runs)');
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

describe('trips left for a shift (server#373)', () => {
  const TZ = 'Asia/Tokyo';
  const jst = (s: string): Date => new Date(`${s}:00+09:00`);
  const window = (start: Date): { from: Date; to: Date } => ({ from: new Date(start.getTime() - 15 * 60_000), to: new Date(start.getTime() + 60 * 60_000) });
  const left = (o: { shiftStart: string; plannedEnd?: string; date: string; start: string; now: string; timed?: boolean }): boolean => {
    const startAt = jst(o.start);
    const s = { id: 's', operatorId: 'op', vehicleId: 'v', deviceId: 'p', startedAt: jst(o.shiftStart), plannedEndAt: o.plannedEnd === undefined ? null : jst(o.plannedEnd) };
    return tripLeftForShift(s, { serviceDate: o.date, startAt, timedStart: o.timed ?? true }, window(startAt), jst(o.now), TZ);
  };
  const night = { shiftStart: '2026-11-30T20:00' };

  it('any trip of the day the shift started, also after midnight, until its window closes', () => {
    assert.equal(left({ shiftStart: '2026-11-30T06:00', date: '2026-11-30', start: '2026-11-30T18:00', now: '2026-11-30T09:00' }), true);
    assert.equal(left({ ...night, date: '2026-11-30', start: '2026-12-01T01:00', now: '2026-12-01T00:50' }), true);
    assert.equal(left({ ...night, date: '2026-11-30', start: '2026-12-01T01:00', now: '2026-12-01T02:01' }), false);
  });

  it('a shift started after midnight: the service day before counts too', () => {
    assert.equal(left({ shiftStart: '2026-12-01T00:20', date: '2026-11-30', start: '2026-12-01T01:00', now: '2026-12-01T00:30' }), true);
  });

  it('a trip of the next service day only shortly before its start, before and after midnight', () => {
    const next = { ...night, date: '2026-12-01', start: '2026-12-01T01:30' };
    assert.equal(left({ ...next, now: '2026-11-30T23:29' }), false);
    assert.equal(left({ ...next, now: '2026-11-30T23:30' }), true);
    assert.equal(left({ ...next, now: '2026-12-01T01:40' }), true);
    assert.equal(left({ ...night, date: '2026-12-01', start: '2026-12-01T07:00', now: '2026-12-01T00:10' }), false);
  });

  it('the planned shift goes on: its trips of the next service day count until it ends', () => {
    const coach = { ...night, plannedEnd: '2026-12-01T08:00', date: '2026-12-01', start: '2026-12-01T06:00' };
    assert.equal(left({ ...coach, now: '2026-12-01T00:10' }), true);
    assert.equal(left({ ...coach, plannedEnd: '2026-12-01T01:00', now: '2026-12-01T00:10' }), false, 'after the planned end');
  });

  it('a live trip of the next service day without a planned start does not hold the shift, except a planned one', () => {
    const tour = { ...night, date: '2026-12-01', start: '2026-12-01T00:00', now: '2026-11-30T23:50', timed: false };
    assert.equal(left(tour), false);
    assert.equal(left({ ...tour, plannedEnd: '2026-12-01T05:00' }), true);
  });
});
