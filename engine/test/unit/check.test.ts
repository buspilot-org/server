/**
 * System check (server#31, src/core/check.ts): the trip the engine matches
 * now or next, the last position received, and whether riders can see it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Polyline } from '../../src/geo/plane.ts';
import { defaultThresholds } from '../../src/config.ts';
import { progressFromRow } from '../../src/core/cache.ts';
import { positionCheck, ridersCheck, tripCheck } from '../../src/core/check.ts';
import type { TripInstance, TripProgress, TripRuntime, Vehicle } from '../../src/core/types.ts';

const t = defaultThresholds;
const TZ = 'Asia/Tokyo';
// 2026-11-24 09:00 JST
const START = new Date('2026-11-24T00:00:00Z');
const min = (m: number): Date => new Date(START.getTime() + m * 60_000);
const vehicle: Vehicle = { id: 'v1', operatorId: 'op', deviceId: null, signInRequired: true };

function trip(id: string, over: Partial<TripInstance>, progress: Partial<TripProgress> = {}, scheduledVehicleId: string | null = 'v1'): TripRuntime {
  const instance: TripInstance = {
    id, operatorId: 'op', serviceDate: '2026-11-24', kind: 'scheduled', tripId: `trip-${id}`, routeId: 'r', pattern: null, itinerary: null,
    title: null, visibleUntil: null, startAt: min(0), endAt: min(30), timedStart: true, timedEnd: true, notBefore: null, ...over,
  };
  const base = progressFromRow({
    id, operatorId: 'op', serviceDate: instance.serviceDate, kind: instance.kind, tripId: instance.tripId, patternId: null, routeId: 'r',
    startTimeS: null, vehicleId: null, defaultVehicleId: null, status: 'planned', startedBy: 'schedule', progressM: 0, progressAt: null,
    lastConfirmedStopSequence: null, offRouteSince: null, startedAt: null, endedAt: null, run: 0, stopEvents: [], title: null, visibleUntil: null,
    createdAt: START, notBefore: null, plannedStart: null, plannedStops: [],
  }, instance);
  return { instance, scheduledVehicleId, progress: { ...base, ...progress } };
}

describe('system check: trip', () => {
  it('a running trip of the vehicle wins', () => {
    const run = trip('A', {}, { status: 'active', vehicleId: 'v1', startedAt: min(1) });
    const r = tripCheck([trip('B', { startAt: min(5), endAt: min(35) }), run], vehicle, min(10), TZ, t);
    assert.equal(r.status, 'running');
    assert.equal('trip' in r ? r.trip.instance.id : null, 'A');
  });

  it('due: window open; its own trip before one any vehicle may run', () => {
    const any = trip('ANY', { startAt: min(0) }, {}, null);
    const own = trip('OWN', { startAt: min(5) });
    const r = tripCheck([any, own], vehicle, min(-5), TZ, t);
    assert.equal(r.status, 'due');
    assert.equal('trip' in r ? r.trip.instance.id : null, 'OWN');
  });

  it('due: the nearest planned start, so a trip nobody drove does not hide the next one (server#533)', () => {
    // Every 30 minutes, 25 minutes long: A at 0, B at 30, C at 60.
    const trips = ['C', 'A', 'B'].map((id) => {
      const start = { A: 0, B: 30, C: 60 }[id] ?? 0;
      return trip(id, { startAt: min(start), endAt: min(start + 25) });
    });
    const at = (m: number): string | null => {
      const r = tripCheck(trips, vehicle, min(m), TZ, t);
      return 'trip' in r ? r.trip.instance.id : null;
    };
    assert.equal(at(10), 'A', 'a late bus still has its trip');
    assert.equal(at(15), 'A', 'equally near: the earlier one');
    assert.equal(at(16), 'B', 'A is due until 55');
    assert.equal(at(44), 'B');
    assert.equal(at(46), 'C');
    // The kind still goes first.
    const any = trip('ANY', { startAt: min(30), endAt: min(55) }, {}, null);
    const r = tripCheck([any, trip('OWN', { startAt: min(0), endAt: min(25) })], vehicle, min(30), TZ, t);
    assert.equal('trip' in r ? r.trip.instance.id : null, 'OWN');
  });

  it('due: trips from the first stop where the vehicle waits go first (out and back, late for the way out)', () => {
    const from = (stopId: string): Partial<TripInstance> => ({
      pattern: {
        id: stopId, operatorId: 'op', routeId: 'r', shape: new Polyline([{ x: 0, y: 0 }, { x: 1000, y: 0 }]),
        stops: [{ sequence: 1, stopId, distM: 0, arrivalOffsetS: 0, departureOffsetS: 0, point: { x: 0, y: 0 } }],
      },
    });
    const trips = [
      trip('OUT', { ...from('station'), startAt: min(0), endAt: min(8) }), trip('BACK', { ...from('hotel'), startAt: min(10), endAt: min(18) }),
      trip('OUT 2', { ...from('station'), startAt: min(20), endAt: min(28) }),
    ];
    const at = (waitingAt: string | undefined, m = 6): string | null => {
      const r = tripCheck(trips, vehicle, min(m), TZ, t, waitingAt);
      return 'trip' in r ? r.trip.instance.id : null;
    };
    assert.equal(at('station'), 'OUT');
    assert.equal(at(undefined), 'BACK');
    assert.equal(at('elsewhere'), 'BACK', 'no due trip starts there');
    assert.equal(at('station', 11), 'OUT 2', 'of those from there, the nearest');
  });

  it('due: live trips without a timetable stay earliest first', () => {
    const live = (id: string, start: number): TripRuntime => trip(
      id, { kind: 'live', tripId: null, startAt: min(start), endAt: min(start + 60) }, { vehicleId: 'v1' }, 'v1');
    const r = tripCheck([live('SECOND', 30), live('FIRST', 0)], vehicle, min(30), TZ, t);
    assert.equal('trip' in r ? r.trip.instance.id : null, 'FIRST', 'the engine starts this one');
  });

  it('later: the next trip today whose window has not opened', () => {
    const r = tripCheck([trip('PM', { startAt: min(300), endAt: min(330) }), trip('NOON', { startAt: min(120), endAt: min(150) })], vehicle, min(0), TZ, t);
    assert.equal(r.status, 'later');
    assert.equal('trip' in r ? r.trip.instance.id : null, 'NOON');
  });

  it('none: trips over today, trips for other vehicles only, or nothing today', () => {
    const done = trip('A', { startAt: min(-120), endAt: min(-90) }, { status: 'completed', vehicleId: 'v1', startedAt: min(-120), endedAt: min(-90) });
    assert.deepEqual(tripCheck([done], vehicle, min(0), TZ, t), { status: 'none', reason: 'no_trip_left_today' });
    const other = trip('B', { startAt: min(60) }, {}, 'v2');
    assert.deepEqual(tripCheck([other], vehicle, min(0), TZ, t), { status: 'none', reason: 'other_vehicles' });
    const tomorrow = trip('C', { serviceDate: '2026-11-25', startAt: min(24 * 60) });
    assert.deepEqual(tripCheck([tomorrow], vehicle, min(0), TZ, t), { status: 'none', reason: 'no_trip_today' });
  });

  it('a cancelled trip does not count; staff moving a trip to this vehicle does', () => {
    const cancelled = trip('A', { startAt: min(60) }, { status: 'cancelled' });
    assert.deepEqual(tripCheck([cancelled], vehicle, min(0), TZ, t), { status: 'none', reason: 'no_trip_today' });
    const moved = trip('B', { startAt: min(60), endAt: min(90) }, { vehicleId: 'v1' }, 'v2');
    assert.equal(tripCheck([moved], vehicle, min(0), TZ, t).status, 'later');
  });

  it('a due live trip without a first planned time yields to a due timed one (server#121); later goes by the window', () => {
    const ret = trip('RET', { kind: 'live', tripId: null, pattern: null, timedStart: false, timedEnd: false, startAt: min(-600), endAt: min(24 * 60) }, { vehicleId: 'v1' }, 'v1');
    const out = trip('OUT', { kind: 'live', tripId: null, pattern: null, startAt: min(30), endAt: min(90) }, { vehicleId: 'v1' }, 'v1');
    const id = (r: ReturnType<typeof tripCheck>): string | null => ('trip' in r ? r.trip.instance.id : null);
    assert.equal(id(tripCheck([ret, out], vehicle, min(0), TZ, t)), 'RET', 'OUT not due yet');
    assert.equal(id(tripCheck([ret, out], vehicle, min(20), TZ, t)), 'OUT', 'OUT due: the engine starts it, not RET');
    // An earliest start moves a timed trip's window, and with it "later".
    const a = trip('A', { kind: 'live', tripId: null, pattern: null, startAt: min(60), endAt: min(90), notBefore: min(200) }, { vehicleId: 'v1' }, 'v1');
    const b = trip('B', { kind: 'live', tripId: null, pattern: null, startAt: min(120), endAt: min(240) }, { vehicleId: 'v1' }, 'v1');
    assert.equal(id(tripCheck([a, b], vehicle, min(0), TZ, t)), 'B');
  });

  it('a live trip on a pattern with a planned start is listed among the scheduled trips by time, before one without (server#355)', () => {
    const p = { id: 'p', operatorId: 'op', routeId: 'r', shape: new Polyline([{ x: 0, y: 0 }, { x: 1000, y: 0 }]), stops: [] };
    const live = (id: string, start: number, timed: boolean) => trip(
      id, { kind: 'live', tripId: null, pattern: p, startAt: min(start), endAt: min(start + 30), timedStart: timed, timedEnd: timed }, { vehicleId: 'v1' }, 'v1');
    const id = (r: ReturnType<typeof tripCheck>): string | null => ('trip' in r ? r.trip.instance.id : null);
    const sched = trip('S', { startAt: min(5), endAt: min(35) }, {}, 'v1');
    assert.equal(id(tripCheck([live('X', 10, true), sched], vehicle, min(0), TZ, t)), 'S');
    assert.equal(id(tripCheck([live('X', 1, true), sched], vehicle, min(0), TZ, t)), 'X');
    assert.equal(id(tripCheck([live('U', -60, false), live('X', 1, true)], vehicle, min(0), TZ, t)), 'X');
  });

  it('a live trip only for the vehicle staff set', () => {
    const live = trip('L', { kind: 'live', tripId: null, startAt: min(10), endAt: min(60) }, { vehicleId: 'v2' }, 'v2');
    assert.deepEqual(tripCheck([live], vehicle, min(0), TZ, t), { status: 'none', reason: 'other_vehicles' });
    const mine = trip('M', { kind: 'live', tripId: null, startAt: min(10), endAt: min(60) }, { vehicleId: 'v1' }, 'v1');
    assert.equal(tripCheck([mine], vehicle, min(0), TZ, t).status, 'due');
  });

  it('a trip of yesterday\'s service day still running past midnight is due', () => {
    // Service day 2026-11-23, starts 23:50 JST, ends 00:30 JST; now 00:10 JST on the 24th.
    const late = trip('NIGHT', { serviceDate: '2026-11-23', startAt: new Date('2026-11-23T14:50:00Z'), endAt: new Date('2026-11-23T15:30:00Z') });
    const r = tripCheck([late], vehicle, new Date('2026-11-23T15:10:00Z'), TZ, t);
    assert.equal(r.status, 'due');
  });

  it('a trip of yesterday\'s service day still to come after midnight (25:00) is later; one that is over is not', () => {
    const at = (hhmm: string): Date => new Date(`2026-11-24T${hhmm}:00+09:00`);
    const night = trip('NIGHT', { serviceDate: '2026-11-23', startAt: at('01:00'), endAt: at('01:30') });
    assert.equal(tripCheck([night], vehicle, at('00:10'), TZ, t).status, 'later');
    assert.equal(tripCheck([night], vehicle, at('00:50'), TZ, t).status, 'due');
    assert.deepEqual(tripCheck([night], vehicle, at('02:30'), TZ, t), { status: 'none', reason: 'no_trip_today' });
  });

  it('the service date is the operator\'s local date', () => {
    // 2026-11-24 23:30 UTC is 2026-11-25 08:30 JST.
    const tr = trip('A', { serviceDate: '2026-11-25', startAt: new Date('2026-11-25T00:00:00Z'), endAt: new Date('2026-11-25T00:30:00Z') });
    assert.equal(tripCheck([tr], vehicle, new Date('2026-11-24T23:30:00Z'), TZ, t).status, 'later');
  });
});

describe('system check: position', () => {
  it('none before any position; received within staleAfterS; old after', () => {
    assert.equal(positionCheck(undefined, null, min(0), 120).status, 'none');
    const r = { receivedAt: min(0), fixAt: min(0), shiftId: 's1' };
    assert.deepEqual(positionCheck(r, 's1', new Date(min(0).getTime() + 30_000), 120), {
      status: 'received', receivedAt: min(0), fixAt: min(0), ageS: 30, fixAgeS: 30, from: 'this_shift',
    });
    assert.equal(positionCheck(r, 's1', min(3), 120).status, 'old');
  });

  it('an old fix that just arrived (no new GPS fix, or a queue drained late) is old', () => {
    const r = { receivedAt: min(10), fixAt: min(0), shiftId: 's1' };
    const c = positionCheck(r, 's1', min(10), 120);
    assert.equal(c.status, 'old');
    assert.equal(c.ageS, 0);
    assert.equal(c.fixAgeS, 600);
  });

  it('tells this shift\'s phone from another shift and the fixed device', () => {
    assert.equal(positionCheck({ receivedAt: min(0), fixAt: min(0), shiftId: 'old' }, 's1', min(0), 120).from, 'other_shift');
    assert.equal(positionCheck({ receivedAt: min(0), fixAt: min(0), shiftId: null }, 's1', min(0), 120).from, 'fixed_device');
  });
});

describe('system check: riders', () => {
  const reach = { routeActive: true, public: false, audiences: 1, members: 3, followers: 2, hidden: false };

  it('visible: public, or an audience with members', () => {
    assert.equal(ridersCheck({ ...reach, public: true, audiences: 0, members: 0 }, true).status, 'visible');
    assert.deepEqual(ridersCheck(reach, true), { status: 'visible', reason: null, public: false, audiences: 1, members: 3, followers: 2 });
  });

  it('not visible, with the reason', () => {
    assert.equal(ridersCheck({ ...reach, audiences: 0, members: 0 }, true).reason, 'no_audience');
    assert.equal(ridersCheck({ ...reach, members: 0 }, true).reason, 'no_members');
    assert.equal(ridersCheck({ ...reach, routeActive: false, audiences: 0, members: 0 }, true).reason, 'route_inactive');
    assert.equal(ridersCheck({ ...reach, hidden: true }, true).reason, 'trip_hidden');
  });

  it('no trip, or rider data not loaded', () => {
    assert.equal(ridersCheck(reach, false).status, 'no_trip');
    assert.deepEqual(ridersCheck(null, true), { status: 'unknown', reason: 'not_loaded', public: false, audiences: 0, members: 0, followers: 0 });
  });
});
