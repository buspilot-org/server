/**
 * Timetable-based alerts (server#94): service days, triggers and which
 * passes are due, from an imported operator's cached timetable.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TimetableIndex } from '../../src/alerts/timetable.ts';
import { FIRST_STOP_LEAD_S, addDays, duePasses, indexTimetable, runsOn, stillDue, tripDateKey } from '../../src/alerts/timetable.ts';
import { ROUTE, hhmm, subscription } from '../replay/harness.ts';
import { daily, holidaysOff, stop, timetable, weekdays } from '../replay/timetables.ts';

const at = (local: string): Date => new Date(`${local}+09:00`);
const idx: TimetableIndex = indexTimetable(timetable());
const none = new Set<string>();
const due = (sub = subscription('A', 2), now = at('2026-12-02T08:03:00'), live = none) =>
  duePasses(sub, idx, now, live).map((p) => `${p.tripId}@${p.sequence}/${p.serviceDate}`);

describe('timetable alerts: service days (private.calendar_runs_on)', () => {
  it('weekdays, validity, removed and added dates, national holidays', () => {
    const h = new Set(['2026-11-23']);
    assert.equal(runsOn(weekdays, '2026-12-02', h), true, 'Wednesday');
    assert.equal(runsOn(weekdays, '2026-12-06', h), false, 'Sunday');
    assert.equal(runsOn(weekdays, '2026-12-28', h), false, 'removed (year-end break)');
    assert.equal(runsOn(weekdays, '2026-12-27', h), true, 'added, though a Sunday in a removed range');
    assert.equal(runsOn(weekdays, '2027-04-01', h), false, 'after the calendar ends');
    assert.equal(runsOn(weekdays, '2026-11-23', h), true, 'a holiday counts only if the calendar skips them (imports never do)');
    assert.equal(runsOn(holidaysOff, '2026-11-23', h), false);
    assert.equal(runsOn(holidaysOff, '2026-11-24', h), true);
  });

  it('dates', () => {
    assert.equal(addDays('2026-12-01', -2), '2026-11-29');
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(tripDateKey('T', '2026-12-02'), 'T:2026-12-02');
  });
});

describe('timetable alerts: which passes are due', () => {
  it('"5 minutes before": from 5 min before the scheduled arrival until it', () => {
    // T0800 is at stop 2 at 08:05.
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T07:59:59')), []);
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T08:00:00')), ['T0800@2/2026-12-02']);
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T08:04:59')), ['T0800@2/2026-12-02']);
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T08:05:00')), [], 'not once the bus is due');
  });

  it('only on days the trip runs and the follow is on', () => {
    assert.deepEqual(due(subscription('A', 2), at('2026-12-06T08:03:00')), [], 'T0800 does not run on Sundays');
    assert.deepEqual(due(subscription('A', 2), at('2026-12-28T08:03:00')), [], 'nor in the year-end break');
    assert.deepEqual(due(subscription('A', 2), at('2026-12-27T08:03:00')), ['T0800@2/2026-12-27'], 'but on the added Sunday');
    const thursdays = subscription('A', 2, { schedule: 'weekdays', weekdays: 1 << 3 });
    assert.deepEqual(due(thursdays, at('2026-12-02T08:03:00')), [], 'a Thursday follow on a Wednesday');
    assert.deepEqual(due(thursdays, at('2026-12-03T08:03:00')), ['T0800@2/2026-12-03']);
    const once = subscription('A', 2, { schedule: 'once', onDate: '2026-12-03' });
    assert.deepEqual(due(once, at('2026-12-02T08:03:00')), []);
    assert.deepEqual(due(once, at('2026-12-03T08:03:00')), ['T0800@2/2026-12-03']);
  });

  it('routes, trip and muted as for live alerts', () => {
    // Stop 4 is served by P1 (08:15) and by OTHER (08:10), a route the follow cannot see.
    assert.deepEqual(due(subscription('A', 4), at('2026-12-02T08:07:00')), []);
    assert.deepEqual(due(subscription('A', 4, { routeIds: new Set([ROUTE, 'route-other']) }), at('2026-12-02T08:07:00')), ['O0800@2/2026-12-02']);
    const trip = subscription('A', 2, { scope: 'trip', tripId: 'T0900' });
    assert.deepEqual(due(trip, at('2026-12-02T08:03:00')), [], 'another trip');
    assert.deepEqual(due(trip, at('2026-12-02T09:03:00')), ['T0900@2/2026-12-02']);
    const muted = subscription('A', 2, { mutedUntil: at('2026-12-02T12:00:00') });
    assert.deepEqual(due(muted), []);
    assert.deepEqual(due(subscription('A', 2, { operatorId: 'op-other' })), [], 'another operator');
    assert.deepEqual(due(subscription('A', 2, { scope: 'live_trip', tripInstanceId: 'L', stopSequence: 2 })), [], 'live trips have their own alerts');
  });

  it('a loop alerts at each pass', () => {
    // LOOP serves stop 2 at 10:00 (first stop) and 10:20.
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T10:16:00')), ['L1000@3/2026-12-02']);
    const stops = subscription('A', 2, { trigger: 'stops', triggerValue: 1 });
    assert.deepEqual(due(stops, at('2026-12-02T09:55:00')), ['L1000@1/2026-12-02'], `first stop: ${FIRST_STOP_LEAD_S / 60} min before it leaves`);
  });

  it('the trip\'s first stop counts to the departure, not the arrival (server#123)', () => {
    // WAIT starts at stop 1 at 07:00 and waits there until 07:05.
    const t = timetable();
    const wait = indexTimetable({
      ...t,
      patterns: [...t.patterns, { id: 'WAIT', operatorId: t.operatorId, routeId: ROUTE, shapeId: null }],
      patternStops: [...t.patternStops, stop('WAIT', 1, 1, 0, 300), stop('WAIT', 2, 2, 600)],
      trips: [{ id: 'W0700', patternId: 'WAIT', startTimeS: hhmm('07:00'), calendarId: 'daily' }],
    });
    const passes = (now: Date) => duePasses(subscription('A', 1), wait, now, none);
    assert.deepEqual(passes(at('2026-12-02T06:59:59')), [], 'not 5 min before the arrival');
    const [p] = passes(at('2026-12-02T07:00:00'));
    assert.ok(p, '5 min before the departure');
    assert.equal(p.departure?.getTime(), at('2026-12-02T07:05:00').getTime());
    assert.equal(p.at.getTime(), at('2026-12-02T07:05:00').getTime());
    assert.equal(p.arrival.getTime(), at('2026-12-02T07:00:00').getTime());
    assert.equal(passes(at('2026-12-02T07:04:59')).length, 1, 'due while the bus waits');
    assert.deepEqual(passes(at('2026-12-02T07:05:00')), [], 'not once it leaves');
    assert.equal(stillDue(p, subscription('A', 1), wait, at('2026-12-02T07:03:00')), true);
    const later = indexTimetable({
      ...t,
      patterns: [...t.patterns, { id: 'WAIT', operatorId: t.operatorId, routeId: ROUTE, shapeId: null }],
      patternStops: [...t.patternStops, stop('WAIT', 1, 1, 0, 360), stop('WAIT', 2, 2, 600)],
      trips: [{ id: 'W0700', patternId: 'WAIT', startTimeS: hhmm('07:00'), calendarId: 'daily' }],
    });
    assert.equal(stillDue(p, subscription('A', 1), later, at('2026-12-02T07:03:00')), false, 'the departure moved');
    // A middle stop: no departure, counts to the arrival.
    const [mid] = duePasses(subscription('A', 2), idx, at('2026-12-02T08:03:00'), none);
    assert.equal(mid?.departure, null);
    assert.equal(mid.at.getTime(), mid.arrival.getTime());
  });

  it('a loop: the first pass counts to the departure, the last pass to the arrival', () => {
    const t = timetable();
    const loop = indexTimetable({
      ...t,
      patternStops: t.patternStops.map((x) => (x.patternId === 'LOOP' && x.sequence === 1 ? { ...x, departureOffsetS: 120 }
        : x.patternId === 'LOOP' && x.sequence === 3 ? { ...x, departureOffsetS: 1320 } : x)),
    });
    const [first] = duePasses(subscription('A', 2), loop, at('2026-12-02T09:58:00'), none);
    assert.equal(first?.sequence, 1);
    assert.equal(first.at.getTime(), at('2026-12-02T10:02:00').getTime());
    const [last] = duePasses(subscription('A', 2), loop, at('2026-12-02T10:16:00'), none);
    assert.equal(last?.sequence, 3);
    assert.equal(last.departure, null);
    assert.equal(last.at.getTime(), at('2026-12-02T10:20:00').getTime());
  });

  it('"N stops before": when the trip is due to leave the stop N places earlier', () => {
    // Stop 4 at 08:15; one stop before: stop 3, leaves 08:11 (arrives 08:10).
    const one = subscription('A', 4, { trigger: 'stops', triggerValue: 1 });
    assert.deepEqual(due(one, at('2026-12-02T08:10:59')), []);
    assert.deepEqual(due(one, at('2026-12-02T08:11:00')), ['T0800@4/2026-12-02']);
    // More stops than there are: the first stop (leaves 08:00).
    const many = subscription('A', 4, { trigger: 'stops', triggerValue: 9 });
    assert.deepEqual(due(many, at('2026-12-02T08:00:00')), ['T0800@4/2026-12-02']);
  });

  it('at least a minute before the arrival, when stops share the minute', () => {
    const same = indexTimetable(timetable({ patternStops: [stop('P1', 1, 1, 0), stop('P1', 2, 2, 0)] }));
    const one = subscription('A', 2, { trigger: 'stops', triggerValue: 1 });
    assert.deepEqual(duePasses(one, same, at('2026-12-02T07:59:00'), none).map((p) => p.tripId), ['T0800']);
  });

  it('a night trip after midnight belongs to the service day before', () => {
    // NIGHT starts at 25:10 on 12-01, i.e. 01:10 on 12-02; at stop 2 at 01:15.
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T01:12:00')), ['NIGHT@2/2026-12-01']);
  });

  it('a trigger before midnight for a trip early the next day', () => {
    // EARLY starts 00:01 on 12-03, at stop 2 at 00:06; ten minutes before: 23:56 on 12-02.
    const ten = subscription('A', 2, { triggerValue: 10 });
    assert.deepEqual(due(ten, at('2026-12-02T23:55:59')), []);
    assert.deepEqual(due(ten, at('2026-12-02T23:56:00')), ['EARLY@2/2026-12-03']);
  });

  it('a trip with a trip instance that day is left to live alerts', () => {
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T08:03:00'), new Set([tripDateKey('T0800', '2026-12-02')])), []);
    assert.deepEqual(due(subscription('A', 2), at('2026-12-02T08:03:00'), new Set([tripDateKey('T0800', '2026-12-01')])), ['T0800@2/2026-12-02']);
  });
});

describe('timetable alerts: still due before sending', () => {
  const sub = subscription('A', 2);
  const [pass] = duePasses(sub, idx, at('2026-12-02T08:03:00'), none);
  assert.ok(pass);
  const now = at('2026-12-02T08:03:30');

  it('while the timetable and the follow are unchanged and the bus is not due yet', () => {
    assert.equal(stillDue(pass, sub, idx, now), true);
    assert.equal(stillDue(pass, sub, idx, at('2026-12-02T08:05:00')), false, 'due now');
    assert.equal(stillDue(pass, sub, undefined, now), false, 'the operator is no longer imported');
  });

  it('not when the follow changed', () => {
    assert.equal(stillDue(pass, subscription('A', 2, { mutedUntil: at('2026-12-02T09:00:00') }), idx, now), false);
    assert.equal(stillDue(pass, subscription('A', 2, { routeIds: new Set() }), idx, now), false);
    assert.equal(stillDue(pass, subscription('A', 3), idx, now), false);
    assert.equal(stillDue(pass, subscription('A', 2, { schedule: 'once', onDate: '2026-12-03' }), idx, now), false);
  });

  it('not when a new timetable moved, removed or stopped the trip', () => {
    const t = timetable();
    const moved = indexTimetable({ ...t, trips: t.trips.map((x) => (x.id === 'T0800' ? { ...x, startTimeS: hhmm('08:10') } : x)) });
    assert.equal(stillDue(pass, sub, moved, now), false, 'another time');
    const gone = indexTimetable({ ...t, trips: t.trips.filter((x) => x.id !== 'T0800') });
    assert.equal(stillDue(pass, sub, gone, now), false, 'trip removed');
    const off = indexTimetable({ ...t, calendars: [{ ...weekdays, removed: [{ start: '2026-12-02', end: '2026-12-02' }] }, daily, holidaysOff] });
    assert.equal(stillDue(pass, sub, off, now), false, 'not running that day any more');
    assert.equal(stillDue(pass, sub, indexTimetable(t), now), true, 'a new index of the same timetable');
  });
});
