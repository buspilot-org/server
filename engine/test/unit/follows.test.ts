/** Which follows apply to a trip, and at which passes (src/alerts/follows.ts, server#73). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { appliesTo, indexFollows, onSchedule, stillApplies, targetsOf, weekdayBit } from '../../src/alerts/follows.ts';
import type { Pattern, TripInstance } from '../../src/core/types.ts';
import { Polyline } from '../../src/geo/plane.ts';
import { OPERATOR, ROUTE, audienceFollow, liveFollow, subscription } from '../replay/harness.ts';

/** A loop: stops a, b, c, b (b served twice), d. */
function pattern(stopIds: (string | undefined)[]): Pattern {
  return {
    id: 'p1', operatorId: OPERATOR, routeId: ROUTE, shape: new Polyline([{ x: 0, y: 0 }, { x: 4000, y: 0 }]),
    stops: stopIds.map((stopId, i) => ({
      sequence: i + 1, stopId, distM: i * 800, arrivalOffsetS: i * 180, departureOffsetS: i * 180, point: { x: i * 800, y: 0 },
    })),
  };
}

function trip(over: Partial<TripInstance> = {}): TripInstance {
  return {
    id: 'T1', operatorId: OPERATOR, serviceDate: '2026-11-24', kind: 'scheduled', tripId: 'trip-1', routeId: ROUTE,
    pattern: pattern(['a', 'b', 'c', 'b', 'd']), itinerary: null, title: null, visibleUntil: null,
    startAt: new Date('2026-11-23T22:30:00Z'), endAt: new Date('2026-11-23T23:00:00Z'), timedStart: true, timedEnd: true, notBefore: null,
    ...over,
  };
}

const follow = (id: string, stopId: string, over = {}) => subscription(id, 0, { stopId, ...over });

describe('follows: schedule', () => {
  it('weekday bits: Monday is bit 0, Sunday bit 6', () => {
    assert.equal(weekdayBit('2026-11-23'), 1, 'Monday');
    assert.equal(weekdayBit('2026-11-24'), 2, 'Tuesday');
    assert.equal(weekdayBit('2026-11-29'), 64, 'Sunday');
  });

  it('every day the trip runs, selected weekdays, once', () => {
    assert.equal(onSchedule(follow('A', 'b'), '2026-11-29'), true);
    const weekdays = follow('A', 'b', { schedule: 'weekdays', weekdays: 0b0011111 });
    assert.equal(onSchedule(weekdays, '2026-11-27'), true, 'Friday');
    assert.equal(onSchedule(weekdays, '2026-11-28'), false, 'Saturday');
    const once = follow('A', 'b', { schedule: 'once', onDate: '2026-11-24' });
    assert.equal(onSchedule(once, '2026-11-24'), true);
    assert.equal(onSchedule(once, '2026-11-25'), false);
  });
});

describe('follows: scope and access', () => {
  it('stop and routes: trips of the routes in routeIds (access checked when loading)', () => {
    assert.equal(appliesTo(follow('A', 'b'), trip()), true);
    assert.equal(appliesTo(follow('A', 'b', { routeIds: new Set(['other']) }), trip()), false);
    assert.equal(appliesTo(follow('A', 'b', { scope: 'routes' }), trip()), true);
    assert.equal(appliesTo(follow('A', 'b'), trip({ routeId: null, kind: 'live', tripId: null })), false, 'a live trip without a route');
    assert.equal(appliesTo(follow('A', 'b', { operatorId: 'other-op' }), trip()), false);
  });

  it('trip: only that trip', () => {
    assert.equal(appliesTo(follow('A', 'b', { scope: 'trip', tripId: 'trip-1' }), trip()), true);
    assert.equal(appliesTo(follow('A', 'b', { scope: 'trip', tripId: 'trip-2' }), trip()), false);
    assert.equal(appliesTo(follow('A', 'b', { scope: 'trip', tripId: 'trip-1' }), trip({ kind: 'live', tripId: null })), false);
  });

  it('live_trip: that live trip, whatever its route or schedule', () => {
    const live = trip({ id: 'L1', kind: 'live', tripId: null, routeId: null });
    assert.equal(appliesTo(liveFollow('A', 'L1', 2), live), true);
    assert.equal(appliesTo(liveFollow('A', 'L2', 2), live), false);
  });

  it('audience: the audience\'s live trips (liveTripIds, access checked when loading), on schedule (server#122)', () => {
    const live = trip({ id: 'L1', kind: 'live', tripId: null, routeId: null });
    assert.equal(appliesTo(audienceFollow('A', 'b', ['L1', 'L2']), live), true);
    assert.equal(appliesTo(audienceFollow('A', 'b', ['L2']), live), false, 'a live trip of another audience');
    assert.equal(appliesTo(audienceFollow('A', 'b', ['T1']), trip()), false, 'never a scheduled trip');
    const tuesday = trip({ id: 'L1', kind: 'live', tripId: null, routeId: null, serviceDate: '2026-11-24' });
    assert.equal(appliesTo(audienceFollow('A', 'b', ['L1'], { schedule: 'weekdays', weekdays: 32 }), tuesday), false, 'Saturdays only');
    assert.equal(appliesTo(audienceFollow('A', 'b', ['L1'], { schedule: 'weekdays', weekdays: 2 }), tuesday), true);
  });
});

describe('follows: targets of a trip', () => {
  it('a loop: one target per pass at the followed stop', () => {
    const t = targetsOf(indexFollows([follow('A', 'b'), follow('B', 'd')]), trip());
    assert.deepEqual(t.map((x) => `${x.sub.id}@${String(x.sequence)}`), ['A@2', 'A@4', 'B@5']);
  });

  it('a trip that skips the stop has no target for it; other stops are unaffected', () => {
    const skipping = trip({ pattern: pattern(['a', 'c', 'd']) });
    assert.deepEqual(targetsOf(indexFollows([follow('A', 'b'), follow('B', 'd')]), skipping).map((x) => x.sub.id), ['B']);
  });

  it('a new timetable (another pattern with the same stops, other sequences) keeps the follow', () => {
    const v2 = trip({ pattern: { ...pattern(['x', 'a', 'b', 'c', 'd']), id: 'p2' } });
    assert.deepEqual(targetsOf(indexFollows([follow('A', 'b')]), v2).map((x) => x.sequence), [3]);
  });

  it('live_trip: its planned stop only', () => {
    const live = trip({ id: 'L1', kind: 'live', tripId: null });
    assert.deepEqual(targetsOf(indexFollows([liveFollow('A', 'L1', 3), liveFollow('B', 'L1', 9)]), live).map((x) => `${x.sub.id}@${String(x.sequence)}`), ['A@3']);
  });

  it('audience: every pass of each of the audience\'s live trips at the stop; outbound and return alert separately', () => {
    const outbound = trip({ id: 'OUT', kind: 'live', tripId: null, routeId: null, pattern: pattern(['club', 'x', 'away']) });
    const ret = trip({ id: 'RET', kind: 'live', tripId: null, routeId: null, pattern: pattern(['away', 'x', 'club']) });
    const index = indexFollows([audienceFollow('A', 'club', ['OUT', 'RET']), audienceFollow('B', 'away', ['OUT'])]);
    assert.deepEqual(targetsOf(index, outbound).map((x) => `${x.sub.id}@${String(x.sequence)}`), ['A@1', 'B@3']);
    assert.deepEqual(targetsOf(index, ret).map((x) => `${x.sub.id}@${String(x.sequence)}`), ['A@3']);
    const sub = audienceFollow('A', 'club', ['OUT', 'RET']);
    assert.equal(stillApplies(sub, ret, 3), true);
    assert.equal(stillApplies({ ...sub, liveTripIds: new Set(['OUT']) }, ret, 3), false, 'membership lost, or the trip no longer shared with the audience');
  });

  it('off schedule: no target', () => {
    assert.deepEqual(targetsOf(indexFollows([follow('A', 'b', { schedule: 'once', onDate: '2026-11-25' })]), trip()), []);
  });

  it('before sending: the target must still apply with the follow as now loaded', () => {
    const sub = follow('A', 'b');
    assert.equal(stillApplies(sub, trip(), 4), true);
    assert.equal(stillApplies(sub, trip(), 3), false, 'another stop');
    assert.equal(stillApplies({ ...sub, routeIds: new Set() }, trip(), 4), false, 'the route was removed or access lost');
  });
});
