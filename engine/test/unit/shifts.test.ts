import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EndedShift, LeftBus, OpenShift, ShiftContext, ShiftTrip } from '../../src/core/shifts.ts';
import { ENDED_SHIFT_LATE_S, MAX_SHIFT_S, buildRouting, defaultShiftSettings, hadVehicleSince, otherShiftOnBus, resolveDevice, sharedVehicles, shiftEndDue, shiftServiceDay, tripLeftForShift, tripOverBefore } from '../../src/core/shifts.ts';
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

describe('another shift had the bus (server#420)', () => {
  const mine = { id: 'mine', vehicleId: 'bus-1', endedAt: min(100) };
  const at = (m: number, o: { open?: OpenShift[]; ended?: EndedShift[]; left?: LeftBus[] }): boolean =>
    otherShiftOnBus(mine, min(m), { open: [], ended: [], left: [], ...o });
  const ended = (from: number, to: number, o: Partial<EndedShift> = {}): EndedShift => ({
    id: 'other', operatorId: 'op', vehicleId: 'bus-1', deviceId: 'PHONE-B', startedAt: min(from), endedAt: min(to), ...o,
  });
  const left = (from: number, to: number, o: Partial<LeftBus> = {}): LeftBus => ({ shiftId: 'other', vehicleId: 'bus-1', from: min(from), to: min(to), ...o });

  it('while it was on the bus, also if it has changed to another one since', () => {
    const moved = { open: [shift({ id: 'other', vehicleId: 'bus-2', startedAt: min(10), vehicleSince: min(40) })], left: [left(10, 40)] };
    assert.deepEqual([5, 10, 20, 39, 40, 50].map((m) => at(m, moved)), [false, false, true, true, false, false]);
  });

  it('after the shift\'s end: from then on, also once the other shift has left', () => {
    const after = { left: [left(110, 140)] };
    assert.deepEqual([105, 110, 120, 150].map((m) => at(m, after)), [false, false, true, true]);
    assert.deepEqual([80, 95, 101, 150].map((m) => at(m, { left: [left(90, 120)] })), [false, true, true, true], 'on the bus at the end');
    assert.deepEqual([95, 101].map((m) => at(m, { left: [left(80, 90)] })), [false, false], 'gone before the end');
    assert.equal(at(150, { left: [left(110, 115)] }), false, 'only a moment');
  });

  it('from when it came to the bus, not from its start', () => {
    const came = { open: [shift({ id: 'other', startedAt: min(10), vehicleSince: min(40) })], left: [left(10, 40, { vehicleId: 'bus-2' })] };
    assert.deepEqual([20, 41].map((m) => at(m, came)), [false, true]);
    assert.deepEqual([20, 41, 61].map((m) => at(m, { ended: [ended(10, 60, { vehicleSince: min(40) })] })), [false, true, false]);
  });

  it('not for five minutes or less, unless it is still there', () => {
    assert.equal(at(12, { left: [left(10, 15)] }), false);
    assert.equal(at(12, { left: [left(10, 16)] }), true);
    assert.equal(at(12, { ended: [ended(10, 15)] }), false);
    assert.equal(at(12, { ended: [ended(10, 16)] }), true);
    assert.equal(at(12, { open: [shift({ id: 'other', startedAt: min(10) })] }), true);
  });

  it('not the shift itself, another bus, or an open shift without a phone', () => {
    assert.equal(at(12, { open: [shift({ id: 'mine' })], ended: [ended(0, 60, { id: 'mine' })], left: [left(0, 60, { shiftId: 'mine' })] }), false);
    assert.equal(at(12, { ended: [ended(0, 60, { vehicleId: 'bus-2' })], left: [left(0, 60, { vehicleId: 'bus-2' })] }), false);
    assert.equal(at(12, { open: [shift({ id: 'other', deviceId: null })] }), false);
  });
});

describe('vehicle resolution: a shift that changed buses (server#423)', () => {
  const bus2 = { ...signIn, id: 'bus-2' };
  const bus3 = { ...signIn, id: 'bus-3' };
  const stay = (vehicleId: string, from: number, to: number): LeftBus => ({ shiftId: 'shift-1', vehicleId, from: min(from), to: min(to) });
  const on3 = shift({ vehicleId: 'bus-3', vehicleSince: min(100) });
  const where = (left: LeftBus[], at: number, vehicles = [signIn, bus2, bus3]): string => {
    const open = resolveDevice(buildRouting(vehicles, [on3], [], min(200), left), 'PHONE-A', min(at));
    const ended: EndedShift = { id: on3.id, operatorId: 'op', vehicleId: 'bus-3', deviceId: 'PHONE-A', startedAt: T0, vehicleSince: min(100), endedAt: min(150) };
    const over = resolveDevice(buildRouting(vehicles, [], [ended], min(200), left), 'PHONE-A', min(at));
    const text = (r: typeof open): string => (r.kind === 'none' ? 'none' : `${r.kind === 'left_bus' ? 'left ' : ''}${r.vehicle.id}`);
    assert.equal(text(open), text(over), 'open and ended alike');
    return text(open);
  };

  it('each position goes to the bus of its time', () => {
    const left = [stay('bus-2', 40, 100), stay('bus-1', 0, 40)];
    assert.deepEqual([-1, 0, 39, 41, 99, 100, 120].map((m) => where(left, m)), ['none', 'left bus-1', 'left bus-1', 'left bus-2', 'left bus-2', 'bus-3', 'bus-3']);
  });

  it('a stay of five minutes or less counts for the bus after it', () => {
    assert.equal(where([stay('bus-1', 0, 95), stay('bus-2', 95, 100)], 97), 'bus-3');
    assert.equal(where([stay('bus-1', 0, 94), stay('bus-2', 94, 100)], 97), 'left bus-2');
    assert.equal(where([stay('bus-1', 0, 5), stay('bus-2', 5, 100)], 3), 'left bus-2');
  });

  it('back on its bus after a moment on the wrong one: it never left', () => {
    assert.equal(where([stay('bus-3', 0, 97), stay('bus-2', 97, 100)], 50), 'bus-3');
    assert.equal(where([stay('bus-3', 0, 97), stay('bus-2', 97, 100)], 98), 'bus-3');
    assert.equal(where([stay('bus-3', 0, 50), stay('bus-2', 50, 100)], 20), 'left bus-3', 'really on another bus in between');
  });

  it('a phone that came with the change: its positions stay with the shift it was on before', () => {
    const before: EndedShift = { id: 'shift-0', operatorId: 'op', vehicleId: 'bus-2', deviceId: 'PHONE-A', startedAt: T0, endedAt: min(60) };
    const routing = buildRouting([signIn, bus2, bus3], [on3], [before], min(200), [stay('bus-1', 0, 100)]);
    const at = (m: number): string => {
      const r = resolveDevice(routing, 'PHONE-A', min(m));
      return r.kind === 'none' ? 'none' : `${r.kind} ${r.vehicle.id}`;
    };
    assert.deepEqual([30, 80, 120].map(at), ['ended_shift bus-2', 'left_bus bus-1', 'shift bus-3']);
    // Both ended, loaded in any order.
    const after: EndedShift = { ...before, id: 'shift-1', vehicleId: 'bus-3', vehicleSince: min(100), endedAt: min(150) };
    for (const both of [[before, after], [after, before]]) {
      const r = resolveDevice(buildRouting([signIn, bus2, bus3], [], both, min(200), [stay('bus-1', 0, 100)]), 'PHONE-A', min(30));
      assert.equal(r.kind === 'ended_shift' ? r.vehicle.id : r.kind, 'bus-2');
    }
  });

  it('a bus that is unknown (deleted) or not active gets nothing, nor does the bus now', () => {
    assert.equal(where([stay('bus-2', 40, 100)], 20), 'none');
    assert.equal(where([stay('bus-1', 0, 100)], 20, [bus2, bus3]), 'none');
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

  it('after an end the engine made, positions are looked at again; after the driver\'s end they are not (server#374)', () => {
    const kind = (o: Partial<EndedShift>, at: number, open: OpenShift[] = []) => resolveDevice(buildRouting([signIn], open, [ended(o)], min(90)), 'PHONE-A', min(at)).kind;
    assert.equal(kind({ automatic: true }, 61), 'after_automatic_end');
    assert.equal(kind({ automatic: true }, 30), 'ended_shift');
    assert.equal(kind({ automatic: true }, -1), 'none', 'not before the start');
    assert.equal(kind({ automatic: false }, 61), 'none');
    assert.equal(kind({ automatic: true }, 75, [shift({ id: 'shift-1', startedAt: min(70) })]), 'shift', 'the phone\'s next shift wins');
    // The phone's last shift before the fix decides.
    const two = buildRouting([signIn], [], [ended({ automatic: true }), ended({ id: 'shift-1', startedAt: min(61), endedAt: min(70) })], min(90));
    assert.equal(resolveDevice(two, 'PHONE-A', min(75)).kind, 'none');
  });

  it('two open shifts share a bus only if both phones track', () => {
    const b = shift({ id: 'shift-b', deviceId: 'PHONE-B' });
    assert.deepEqual([...sharedVehicles([shift(), b])], ['bus-1']);
    assert.deepEqual([...sharedVehicles([shift(), { ...b, deviceId: null }])], []);
    assert.deepEqual([...sharedVehicles([shift(), { ...b, vehicleId: 'bus-2' }])], []);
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
    now: min(60), lastSeenAt: min(59), vehicleSince: T0, tripRunning: false, lastTripEndedAt: null, tripLeft: false, ...o,
  });

  it('never while a trip runs', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(600), lastSeenAt: null, tripRunning: true }), s), null);
  });

  it('after the last trip plus the margin', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(89), lastSeenAt: min(88), lastTripEndedAt: min(60) }), s), null);
    assert.equal(shiftEndDue(shift(), ctx({ now: min(90), lastSeenAt: min(89), lastTripEndedAt: min(60) }), s), 'after_last_trip');
  });

  it('a start that reached the server late counts from then', () => {
    const late = shift({ receivedAt: min(1000) });
    assert.equal(shiftEndDue(late, ctx({ now: min(1010), lastSeenAt: null }), s), null, 'its phone gets time to send what it kept');
    assert.equal(shiftEndDue(late, ctx({ now: min(1031), lastSeenAt: null }), s), 'too_long');
    const soon = shift({ receivedAt: min(200) });
    assert.equal(shiftEndDue(soon, ctx({ now: min(231), lastSeenAt: null }), s), null);
    assert.equal(shiftEndDue(soon, ctx({ now: min(320), lastSeenAt: null }), s), 'idle');
  });

  it('not while another trip of the vehicle is left today', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(200), lastSeenAt: min(199), lastTripEndedAt: min(60), tripLeft: true }), s), null);
  });

  it('a trip that ended before the shift started does not count', () => {
    assert.equal(shiftEndDue(shift(), ctx({ now: min(100), lastSeenAt: min(99), lastTripEndedAt: min(-10) }), s), null);
  });

  it('after "Change bus", only a trip that ended since then counts (server#428)', () => {
    const moved = shift({ vehicleSince: min(240) });
    const at = (now: number, ended: number) => shiftEndDue(moved, ctx({ now: min(now), lastSeenAt: min(now - 1), lastTripEndedAt: min(ended), vehicleSince: min(240) }), s);
    assert.equal(at(241, 180), null, 'another driver\'s, during the shift but before the change');
    assert.equal(at(600, 239), null);
    assert.equal(at(329, 300), null);
    assert.equal(at(330, 300), 'after_last_trip');
    const planned = { ...moved, plannedEndAt: min(300) };
    assert.equal(shiftEndDue(planned, ctx({ now: min(330), lastSeenAt: min(329), lastTripEndedAt: min(180), vehicleSince: min(240) }), s), 'planned_end', 'the other rules stay');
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

describe('since when a shift has had its bus (server#428)', () => {
  const stay = (vehicleId: string, from: number, to: number, shiftId = 'shift-1'): LeftBus => ({ shiftId, vehicleId, from: min(from), to: min(to) });
  const had = (left: LeftBus[], since: number | null) => hadVehicleSince(shift({ vehicleSince: since === null ? null : min(since) }), left).getTime();

  it('its start, or the last change', () => {
    assert.equal(had([], null), T0.getTime());
    assert.equal(had([stay('bus-2', 0, 60)], 60), min(60).getTime());
    assert.equal(had([stay('bus-1', 0, 60, 'shift-2'), stay('bus-2', 0, 60)], 60), min(60).getTime(), 'another shift\'s stay');
  });

  it('back after the wrong bus for a moment: it never left', () => {
    assert.equal(had([stay('bus-2', 60, 65), stay('bus-1', 0, 60)], 65), T0.getTime(), 'in any order');
    assert.equal(had([stay('bus-1', 0, 60), stay('bus-2', 60, 62), stay('bus-3', 62, 64)], 64), T0.getTime(), 'two wrong ones');
    assert.equal(had([stay('bus-1', 0, 60), stay('bus-2', 60, 63), stay('bus-1', 63, 100), stay('bus-2', 100, 103)], 103), T0.getTime(), 'twice');
    assert.equal(had([stay('bus-2', 0, 30), stay('bus-1', 30, 60), stay('bus-2', 60, 62)], 62), min(30).getTime());
  });

  it('back after longer: from its return', () => {
    assert.equal(had([stay('bus-1', 0, 60), stay('bus-2', 60, 66)], 66), min(66).getTime());
    assert.equal(had([stay('bus-1', 0, 60), stay('bus-2', 60, 63), stay('bus-3', 63, 66)], 66), min(66).getTime(), 'together');
    assert.equal(had([stay('bus-1', 0, 60)], 62), min(62).getTime(), 'where it was between is not known');
  });
});

it('a trip is over before a shift had the bus: ended, or at its final stop although it ended later (server#436)', () => {
  const over = (reached: number | null, ended: number | null) =>
    tripOverBefore({ reachedEndAt: reached === null ? null : min(reached), endedAt: ended === null ? null : min(ended) }, min(60));
  assert.equal(over(null, 59), true);
  assert.equal(over(null, 60), false);
  assert.equal(over(59, 61), true, 'parked at the final stop, completed later');
  assert.equal(over(59, null), true, 'parked at the final stop, still active');
  assert.equal(over(60, 61), false, 'taken over before the final stop');
  assert.equal(over(null, null), false, 'on its way');
});

describe('trips left for a shift (server#373)', () => {
  const TZ = 'Asia/Tokyo';
  // Times are JST; "1T01:00" is 1 December, "30T20:00" 30 November 2026.
  const jst = (s: string): Date => new Date(`2026-${s.startsWith('30') ? '11' : '12'}-${s.slice(0, s.indexOf('T')).padStart(2, '0')}T${s.slice(s.indexOf('T') + 1)}:00+09:00`);
  const D30 = '2026-11-30';
  const D1 = '2026-12-01';
  const trip = (day: string, start: string, o: Partial<ShiftTrip['instance']> & { endedAt?: string; own?: boolean } = {}): ShiftTrip => {
    const startAt = jst(start);
    const { endedAt, own = true, ...instance } = o;
    return {
      instance: { serviceDate: day, startAt, timedStart: true, timedEnd: true, notBefore: null, ...instance },
      window: { from: new Date(startAt.getTime() - 15 * 60_000), to: new Date(startAt.getTime() + (instance.timedEnd === false ? 24 : 1) * 3_600_000) },
      status: endedAt === undefined ? 'planned' : 'completed', endedAt: endedAt === undefined ? null : jst(endedAt), reachedEndAt: null, own,
    };
  };
  /** Whether a trip is left at `now` for a shift from `from`, as the engine asks. */
  const left = (from: string, trips: ShiftTrip[], now: string, plannedEnd?: string, since?: string): boolean => {
    const s = { id: 's', operatorId: 'op', vehicleId: 'v', deviceId: 'p', startedAt: jst(from), plannedEndAt: plannedEnd === undefined ? null : jst(plannedEnd) };
    const had = jst(since ?? from);
    const ended = trips.flatMap((t) => (t.endedAt ? [t.endedAt.getTime()] : []));
    const last = ended.length === 0 ? null : new Date(Math.max(...ended));
    const day = shiftServiceDay(s, trips, TZ, had);
    return trips.some((t) => tripLeftForShift(s, t, day, last, jst(now), had));
  };

  it('any trip of the shift\'s service day, also after midnight, until its window closes', () => {
    assert.equal(left('30T06:00', [trip(D30, '30T18:00')], '30T09:00'), true);
    assert.equal(left('30T20:00', [trip(D30, '1T01:00')], '1T00:50'), true);
    assert.equal(left('30T20:00', [trip(D30, '1T01:00')], '1T02:01'), false);
  });

  it('a trip of the next service day only after a short pause since the last trip', () => {
    const last = trip(D30, '30T22:50', { endedAt: '30T23:01' });
    assert.equal(left('30T20:00', [last, trip(D1, '1T00:10')], '30T23:40'), true);
    assert.equal(left('30T20:00', [last, trip(D1, '1T02:01')], '1T00:10'), true);
    assert.equal(left('30T20:00', [last, trip(D1, '1T02:02')], '1T00:10'), false);
    assert.equal(left('30T20:00', [last, trip(D1, '1T07:00')], '1T05:30'), false, 'also when the time comes near');
  });

  it('a chain of early trips nobody drives does not hold a forgotten shift', () => {
    const trips = [trip(D30, '1T01:00', { endedAt: '1T01:11' }), trip(D1, '1T03:30'), trip(D1, '1T05:15'), trip(D1, '1T07:00')];
    assert.equal(left('30T20:00', trips, '1T04:29'), true, 'the 03:30 may still be meant');
    assert.equal(left('30T20:00', trips, '1T04:31'), false);
  });

  it('a shift started after midnight for a 25:00 trip belongs to the day before', () => {
    const done = trip(D30, '1T01:00', { endedAt: '1T01:11' });
    assert.equal(left('1T00:40', [trip(D30, '1T01:00'), trip(D1, '1T07:30')], '1T00:45'), true);
    assert.equal(left('1T00:40', [done, trip(D1, '1T07:30'), trip(D1, '1T15:00')], '1T01:41'), false);
  });

  it('a shift started just before midnight for a 00:10 trip belongs to the next day', () => {
    const trips = [trip(D1, '1T00:10', { endedAt: '1T00:21' }), trip(D1, '1T03:30'), trip(D1, '1T09:00')];
    assert.equal(left('30T23:50', trips, '1T00:51'), true);
    assert.equal(left('30T23:50', trips, '1T06:00'), true);
  });

  it('a trip any vehicle may run does not decide the service day', () => {
    // Forgotten from 21:15: an unassigned 00:10 must not make the next day's own trips hold it.
    const any = trip(D1, '1T00:10', { own: false });
    assert.equal(left('30T21:15', [any, trip(D1, '1T07:30'), trip(D1, '1T15:00')], '30T23:15'), true, 'it may still run the 00:10 itself');
    assert.equal(left('30T21:15', [any, trip(D1, '1T07:30'), trip(D1, '1T15:00')], '1T01:15'), false);
    // In use from 23:55: an unassigned 23:40 of the old day must not cut off the own 04:00.
    const own = [trip(D1, '1T00:30', { endedAt: '1T00:41' }), trip(D1, '1T04:00')];
    assert.equal(left('30T23:55', [trip(D30, '30T23:40', { own: false }), ...own], '1T01:11'), true);
  });

  it('another driver\'s night trip before the shift does not make it a night shift', () => {
    const trips = [trip(D30, '1T01:00', { endedAt: '1T01:11' }), trip(D1, '1T05:00', { endedAt: '1T05:20' }), trip(D1, '1T15:00')];
    assert.equal(left('1T01:20', trips, '1T12:00'), true, 'the date it started on: 15:00 is left');
  });

  it('after "Change bus", trips over before it do not count, and the pause starts at the change (server#428)', () => {
    const night = trip(D30, '1T01:00', { endedAt: '1T01:11' });
    const day = [night, trip(D1, '1T07:30', { endedAt: '1T07:41' }), trip(D1, '1T15:00')];
    assert.equal(left('1T00:40', day, '1T08:12', undefined, '1T07:00'), true, 'the 25:00 was another driver\'s');
    assert.equal(left('1T00:40', day, '1T08:12'), false, 'without a change it was this shift\'s');
    assert.equal(left('30T20:00', [trip(D1, '1T02:45')], '1T02:31', undefined, '1T00:30'), true);
    // A forgotten shift still doesn't wait for the morning.
    assert.equal(left('30T20:00', [trip(D1, '1T07:30')], '1T00:31', undefined, '1T00:30'), false);
    // An evening shift does not become one of the next day by a change before midnight.
    const next = [trip(D1, '1T07:30'), trip(D1, '1T15:00')];
    assert.equal(left('30T18:00', [trip(D1, '1T00:10'), ...next], '30T22:01', undefined, '30T22:00'), true);
    assert.equal(left('30T18:00', [trip(D1, '1T00:10', { endedAt: '1T00:21' }), ...next], '1T00:51', undefined, '30T22:00'), false);
  });

  it('the planned shift goes on: its trips of the next service day count until it ends', () => {
    const last = trip(D30, '30T21:00', { endedAt: '30T21:30' });
    assert.equal(left('30T20:00', [last, trip(D1, '1T06:00')], '1T00:10', '1T08:00'), true);
    assert.equal(left('30T20:00', [last, trip(D1, '1T06:00')], '1T01:10', '1T01:00'), false, 'after the planned end');
  });

  it('a live trip of the next service day without times: only with an earliest start, and not all day', () => {
    const last = trip(D30, '30T23:50', { endedAt: '1T00:01' });
    const live = { timedStart: false, timedEnd: false };
    assert.equal(left('30T20:00', [last, trip(D1, '1T00:00', live)], '1T00:31'), false);
    const from = trip(D1, '1T01:15', { ...live, notBefore: jst('1T01:15') });
    assert.equal(left('30T20:00', [last, from], '1T01:10'), true);
    assert.equal(left('30T20:00', [last, from], '1T04:16'), false);
  });
});
