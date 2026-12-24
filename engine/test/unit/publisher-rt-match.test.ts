/** Publishers' live data on our timetable (server#47): trips, service days, delays per stop, positions. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import type { PublisherTrip } from '../../src/publisher-rt/match.ts';
import { Matcher, runId } from '../../src/publisher-rt/match.ts';
import { readFeed } from '../../src/publisher-rt/read.ts';
import { PublisherTimetable } from '../../src/publisher-rt/timetable.ts';
import { FEED_KEY, ROUTE, extras, rtFile, spec } from '../publisher-feed.ts';
import { writeMergedFeeds } from '../timetable-file.ts';

const jst = (s: string): Date => new Date(`${s}+09:00`);
const sec = (s: string): number => jst(s).getTime() / 1000;
const FRI = '2026-12-25';

describe('a publisher\'s live data on our timetable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publisher-rt-'));
  let db: DatabaseSync;
  let timetable: PublisherTimetable;
  before(() => {
    const path = join(dir, 't.sqlite');
    writeMergedFeeds(path, [{ ...spec, realtime: { trip_update_url: ' https://rt.example/tu.pb', vehicle_position_url: 'https://rt.example/vp.pb', alert_url: '', update_interval: 15 } },
      { ...spec, key: '9000020281000-none', operatorId: '00000000-0000-4000-8000-0000000000f2' }], extras);
    db = new DatabaseSync(path, { readOnly: true });
    timetable = new PublisherTimetable(() => db);
  });
  after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const match = (now: string, tu: Record<string, unknown>[] | null, vp: Record<string, unknown>[] | null = null) => new Matcher(timetable).match(FEED_KEY, 'Asia/Tokyo', {
    tripUpdates: tu && readFeed(rtFile(jst(now), tu.map((tripUpdate) => ({ tripUpdate })))),
    vehiclePositions: vp && readFeed(rtFile(jst(now), vp.map((vehicle) => ({ vehicle })))),
  }, jst(now));
  const only = (trips: Map<string, PublisherTrip>): PublisherTrip => {
    assert.equal(trips.size, 1);
    return [...trips.values()][0] as PublisherTrip;
  };
  const delays = (t: PublisherTrip) => t.stops.map((s) => (s.passed ? 'passed' : s.skipped ? 'skipped' : s.arrivalDelayS));

  it('knows the feeds with addresses, trimmed, and none in a file from before', () => {
    assert.deepEqual([...timetable.feeds().values()], [{ key: FEED_KEY, timezone: 'Asia/Tokyo', tripUpdates: 'https://rt.example/tu.pb', vehiclePositions: 'https://rt.example/vp.pb', alerts: null, intervalS: 15 }]);
    const path = join(dir, 'old.sqlite');
    writeMergedFeeds(path, [spec], extras);
    const old = new DatabaseSync(path);
    old.exec('alter table feed drop column realtime');
    assert.equal(new PublisherTimetable(() => old).feeds().size, 0);
    old.close();
    assert.equal(new PublisherTimetable(() => null).feeds().size, 0);
  });

  it('works out delays from predicted times and carries them on to the next stops', () => {
    const { trips, counts } = match(`${FRI}T08:08:00`, [{
      trip: { tripId: 'T1' },
      stopTimeUpdate: [{ stopSequence: 5, stopId: 'S2', arrival: { time: sec(`${FRI}T08:13:00`) }, departure: { time: sec(`${FRI}T08:14:00`) } }],
    }]);
    const t = only(trips);
    assert.equal([...trips.keys()][0], runId(`${FEED_KEY}:T1`, FRI));
    assert.equal(t.pattern.routeId, ROUTE);
    assert.deepEqual(delays(t), ['passed', 180, 210, 210], 'the delay at departure counts from there on');
    assert.equal(t.predicted, true);
    assert.deepEqual(counts, { trips: 1, unknownTrips: 0, extraTrips: 0, wrongDay: 0, unknownStops: 0, oddTimes: 0 });
  });

  it('takes delays as they are given, no data as unknown, and skipped stops', () => {
    const t = only(match(`${FRI}T07:55:00`, [{
      trip: { tripId: 'T1', startDate: '20261225' },
      stopTimeUpdate: [{ stopSequence: 1, departure: { delay: 60 } }, { stopSequence: 5, scheduleRelationship: 1 }, { stopSequence: 10, scheduleRelationship: 2 }],
    }]).trips);
    assert.deepEqual(delays(t), [60, 'skipped', null, null]);
    const whole = only(match(`${FRI}T07:55:00`, [{ trip: { tripId: 'T1' }, delay: 120 }]).trips);
    assert.deepEqual(delays(whole), [120, 120, 120, 120], 'a delay for the whole trip');
  });

  it('finds the service day without a start date, also after midnight', () => {
    const night = match('2026-12-26T00:12:00', [{ trip: { tripId: 'N1' }, stopTimeUpdate: [{ stopSequence: 10, arrival: { time: sec('2026-12-26T00:15:00') } }] }]);
    assert.equal(only(night.trips).serviceDate, FRI, 'Friday\'s trip on Saturday morning');
    assert.deepEqual(delays(only(night.trips)), ['passed', 'passed', 300, 300]);
    // Saturday: no trip runs, and Friday's 08:00 is long over.
    const none = match('2026-12-26T08:05:00', [{ trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 5, arrival: { delay: 0 } }] }]);
    assert.equal(none.trips.size, 0);
    assert.equal(none.counts.wrongDay, 1);
    // A start date the trip does not run on is not corrected.
    assert.equal(match(`${FRI}T08:05:00`, [{ trip: { tripId: 'T1', startDate: '20261226' } }]).counts.wrongDay, 1);
    assert.equal(match(`${FRI}T08:05:00`, [{ trip: { tripId: 'T1', startDate: '2026-12-25' } }]).counts.wrongDay, 1);
  });

  it('leaves out trips and stops the timetable does not have, and impossible times', () => {
    const { trips, counts } = match(`${FRI}T08:05:00`, [
      { trip: { tripId: 'X' } },
      { trip: { tripId: 'T1' }, stopTimeUpdate: [
        { stopSequence: 5, stopId: 'S3', arrival: { delay: 60 } }, // the stop at 5 is S2; S3 is served once: taken by its id
        { stopSequence: 99, arrival: { delay: 60 } },
        { stopId: 'S1', arrival: { delay: 60 } }, // served twice: not clear which
        { stopSequence: 15, arrival: { time: 1 } },
      ] },
    ]);
    assert.deepEqual(counts, { trips: 1, unknownTrips: 1, extraTrips: 0, wrongDay: 0, unknownStops: 2, oddTimes: 1 });
    assert.deepEqual(delays(only(trips)), ['passed', null, 60, 60]);
  });

  it('does not take the bus for gone from the first stop just because the feed leaves that out', () => {
    // 10 minutes late at stop 2, at 08:05: it leaves the first stop at 08:10 at best.
    const late = [{ trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 5, arrival: { delay: 600 } }] }];
    assert.deepEqual(delays(only(match(`${FRI}T08:05:00`, late).trips)), [null, 600, 600, 600]);
    assert.deepEqual(delays(only(match(`${FRI}T08:11:00`, late).trips)), ['passed', 600, 600, 600]);
    // Stops we can't place come first: nothing is said about ours before the first match.
    const renamed = [{ trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 1, stopId: 'S1-new', departure: { delay: 0 } }, { stopSequence: 10, stopId: 'S3', arrival: { delay: 0 } }] }];
    assert.deepEqual(delays(only(match(`${FRI}T08:15:00`, renamed).trips)), [null, null, 0, 0]);
  });

  it('keeps extra runs apart from the trip they copy', () => {
    const on = { trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 1, departure: { delay: 0 } }] };
    const copy = { trip: { tripId: 'T1', scheduleRelationship: 6, startTime: '08:20:00' }, stopTimeUpdate: [{ stopSequence: 1, departure: { delay: 1200 } }] };
    const { trips, counts } = match(`${FRI}T07:55:00`, [on, copy], [{ trip: { tripId: 'T1', scheduleRelationship: 6 }, position: { latitude: 36.7, longitude: 137.2 }, timestamp: sec(`${FRI}T07:55:00`) }]);
    assert.deepEqual(delays(only(trips)), [0, 0, 0, 0]);
    assert.equal(only(trips).position, null);
    assert.equal(counts.extraTrips, 2);
  });

  it('of two entries for a run the newer counts, and of two as old the one that is not a cancellation', () => {
    const says = (timestamp: number | undefined) => ({ trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 1, departure: { delay: 60 } }], ...(timestamp === undefined ? {} : { timestamp }) });
    const off = (timestamp?: number) => ({ trip: { tripId: 'T1', scheduleRelationship: 3 }, ...(timestamp === undefined ? {} : { timestamp }) });
    const now = `${FRI}T07:55:00`;
    for (const list of [[says(undefined), off()], [off(), says(undefined)]]) {
      const t = only(match(now, list).trips);
      assert.equal(t.cancelled, false);
      assert.deepEqual(delays(t), [60, 60, 60, 60]);
    }
    for (const list of [[says(sec(now) - 60), off(sec(now))], [off(sec(now)), says(sec(now) - 60)]]) assert.equal(only(match(now, list).trips).cancelled, true);
  });

  it('a stop counts as passed by a carried delay too, and by the newest vehicle only if it is fresh', () => {
    assert.deepEqual(delays(only(match(`${FRI}T08:14:00`, [{ trip: { tripId: 'T1' }, delay: 60 }]).trips)), ['passed', 'passed', 60, 60]);
    const vehicle = (currentStopSequence: number, at: string) => ({ trip: { tripId: 'T1' }, currentStopSequence, timestamp: sec(at) });
    const now = `${FRI}T07:55:00`;
    const passed = (vp: Record<string, unknown>[]) => match(now, null, vp).trips.get(runId(`${FEED_KEY}:T1`, FRI))?.stops.filter((s) => s.passed).length ?? 0;
    assert.equal(passed([vehicle(10, `${FRI}T07:54:30`)]), 2);
    assert.equal(passed([vehicle(10, `${FRI}T07:50:00`)]), 0, 'old');
    assert.equal(passed([vehicle(10, `${FRI}T07:54:00`), vehicle(5, `${FRI}T07:54:40`)]), 1, 'the newer one');
    assert.equal(passed([vehicle(10, `${FRI}T16:55:00`)]), 0, 'from the future');
  });

  it('does not trust a trip\'s own time that is ahead, and reads only so many entries', () => {
    const now = `${FRI}T07:55:00`;
    assert.deepEqual(only(match(now, [{ trip: { tripId: 'T1' }, delay: 60, timestamp: sec(now) + 9 * 3600 }]).trips).predictedAt, jst(now));
    assert.equal(match(now, Array.from({ length: 30_000 }, () => ({ trip: { tripId: 'X' } }))).counts.unknownTrips, 20_000);
  });

  it('marks a cancelled trip', () => {
    const t = only(match(`${FRI}T07:00:00`, [{ trip: { tripId: 'T1', scheduleRelationship: 3 } }]).trips);
    assert.equal(t.cancelled, true);
    assert.equal(t.predicted, false);
  });

  it('puts the bus on its trip, with the stops behind it', () => {
    const at = sec(`${FRI}T08:11:30`);
    const t = only(match(`${FRI}T08:12:00`, null, [{
      trip: { tripId: 'T1' }, position: { latitude: 36.715, longitude: 137.215, bearing: 360, speed: 10 }, currentStopSequence: 10, currentStatus: 2, timestamp: at,
    }]).trips);
    assert.deepEqual(delays(t), ['passed', 'passed', null, null]);
    assert.ok(t.position);
    assert.equal(t.position.at.getTime(), at * 1000);
    assert.equal(t.position.heading, 0);
    assert.equal(t.position.speedKmh, 36);
    assert.ok(Math.abs(t.position.lat - 36.715) < 1e-5);
  });

  it('shows no bus at 0,0, with swapped coordinates, without a time, or from the future', () => {
    const now = `${FRI}T08:12:00`;
    const at = sec(now);
    for (const v of [{ position: { latitude: 0, longitude: 0 }, timestamp: at }, { position: { latitude: 137.2, longitude: 36.7 }, timestamp: at },
      { position: { latitude: 36.7, longitude: 137.2 }, timestamp: at + 3600 }]) {
      assert.equal([...match(now, null, [{ trip: { tripId: 'T1' }, ...v }]).trips.values()][0]?.position ?? null, null);
    }
    assert.equal(match(now, null, [{ position: { latitude: 36.7, longitude: 137.2 }, timestamp: at }]).trips.size, 0, 'a bus on no trip');
  });

  it('joins predictions and positions of the same run', () => {
    const t = only(match(`${FRI}T08:13:00`,
      [{ trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 10, arrival: { delay: 90 } }] }],
      [{ trip: { tripId: 'T1', startDate: '20261225' }, position: { latitude: 36.715, longitude: 137.215 }, timestamp: sec(`${FRI}T08:11:55`) }]).trips);
    assert.deepEqual(delays(t), ['passed', 'passed', 90, 90]);
    assert.ok(t.position);
  });

  it('keeps a stop whose time is just over ahead while the vehicle is before it', () => {
    const over = (sequence: number) => ({ stopSequence: sequence, departure: { time: sec(`${FRI}T08:11:50`) } });
    const vehicle = (currentStopSequence: number, at = `${FRI}T08:11:55`) => [{ trip: { tripId: 'T1' }, currentStopSequence, timestamp: sec(at) }];
    const at = (update: Record<string, unknown>[], vp: Record<string, unknown>[] | null) => only(match(`${FRI}T08:12:00`, [{ trip: { tripId: 'T1' }, stopTimeUpdate: update }], vp).trips).stops.map((s) => s.passed);
    assert.deepEqual(at([over(5)], null), [true, true, false, false], 'no vehicle: the time decides');
    assert.deepEqual(at([over(5)], vehicle(1)), [true, false, false, false], 'stops behind left out, the vehicle names the one it left');
    assert.deepEqual(at([over(5)], vehicle(5)), [true, false, false, false], 'or the one it is on its way to');
    assert.deepEqual(at([{ stopSequence: 1, departure: { delay: 0 } }, over(5)], vehicle(5)), [true, true, false, false], 'all stops listed: the time decides for the one named');
    assert.deepEqual(at([over(5)], vehicle(10)), [true, true, false, false], 'past it');
    assert.deepEqual(at([over(5)], vehicle(1, `${FRI}T08:08:00`)), [true, true, false, false], 'an old vehicle says nothing');
    const longOver = { stopSequence: 5, departure: { time: sec(`${FRI}T08:08:30`) } };
    assert.deepEqual(at([longOver], vehicle(1)), [true, true, false, false], 'over for more than 3 minutes: missed');
  });

  it('a trip that ended stays ended, whatever stop its vehicle goes on naming', () => {
    // As Kuma Bus did on 2026-12-25: at the terminal at 07:26, still the last stop but one at 07:39.
    const t = only(match(`${FRI}T08:44:00`, [{ trip: { tripId: 'T1' }, stopTimeUpdate: [1, 5, 10, 15].map((stopSequence) => ({ stopSequence, arrival: { delay: 0 }, departure: { delay: 0 } })) }],
      [{ trip: { tripId: 'T1' }, currentStopSequence: 10, timestamp: sec(`${FRI}T08:43:30`) }]).trips);
    assert.ok(t.stops.every((s) => s.passed));
  });
});
