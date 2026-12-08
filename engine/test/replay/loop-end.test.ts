/**
 * A loop whose shape ends on the street it starts on (server#230): the Hotel
 * Asagi Kobe Sannomiya shuttle (supabase/scripts/demo-operators.sql, shape
 * shuttle-1-loop). Its first and last stretch are the same street in opposite
 * directions, and the first and last stop are the hotel. 28 m before the
 * end the route turns sharply, so the hotel is 64 m from an earlier point
 * of the route: every fix there was ambiguous, and a parked bus never
 * confirmed it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LocalPlane } from '../../src/geo/plane.ts';
import { ORIGIN, Scenario, Track, type Fix, type RouteDef, type TripDef } from './harness.ts';

const DATE = '2026-12-08';

const SHUTTLE_1_LOOP = [
  [135.203834, 34.687857], [135.203610, 34.688033], [135.204065, 34.688401], [135.206618, 34.689777], [135.205504, 34.690487],
  [135.205119, 34.690810], [135.204834, 34.691198], [135.204565, 34.691943], [135.204319, 34.692459], [135.204026, 34.692778],
  [135.203264, 34.693325], [135.203114, 34.693490], [135.202949, 34.693794], [135.202760, 34.694829], [135.202403, 34.695544],
  [135.198725, 34.694022], [135.199036, 34.693514], [135.200348, 34.691394], [135.200623, 34.691548], [135.201222, 34.692229],
  [135.201496, 34.692428], [135.203351, 34.693262], [135.203486, 34.693427], [135.204180, 34.692890], [135.204478, 34.692426],
  [135.204906, 34.691276], [135.205134, 34.690933], [135.205506, 34.690589], [135.206732, 34.689837], [135.204065, 34.688401],
  [135.203610, 34.688033], [135.203834, 34.687857],
] as const;

function sannomiyaLoop(trips: TripDef[]): RouteDef {
  const plane = new LocalPlane(ORIGIN);
  const shape = SHUTTLE_1_LOOP.map(([lon, lat]) => plane.toXY({ lon, lat }));
  let length = 0;
  shape.forEach((p, i) => {
    const prev = shape[i - 1];
    if (prev) length += Math.hypot(p.x - prev.x, p.y - prev.y);
  });
  const hotel = shape[0] ?? { x: 0, y: 0 };
  const sannomiya = shape[15] ?? { x: 0, y: 0 };
  return {
    shape,
    stops: [
      { sequence: 1, at: hotel, distM: 0, arrivalOffsetS: 0, departureOffsetS: 0, stopId: 'hotel' },
      { sequence: 2, at: sannomiya, arrivalOffsetS: 300, departureOffsetS: 360, stopId: 'sannomiya' },
      { sequence: 3, at: hotel, distM: length, arrivalOffsetS: 630, departureOffsetS: 630, stopId: 'hotel' },
    ],
    trips,
  };
}

const MIN = 60_000;

/** As tools/demo-drive.ts: wait at the hotel until the start, run the loop, stop 60 s at Sannomiya, end at the hotel. */
function loop(s: Scenario, t: Track, start: Date): { back: Date } {
  t.waitUntil(new Date(start.getTime() - 5_000)).dwell(10);
  const sannomiyaM = s.shape.nearest(s.def.stops[1]?.at ?? { x: 0, y: 0 })?.m ?? 0;
  t.drive(sannomiyaM, 25).dwell(60);
  t.drive(s.shape.length, 25);
  return { back: t.time };
}

const FULL_RUN = ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed'];

describe('replay: a loop ending on its starting street (server#230)', () => {
  it('arrives at the last stop, and the next trip of the bus starts on schedule', async () => {
    const s = await Scenario.create(sannomiyaLoop([
      { id: 'T0820', serviceDate: DATE, start: '08:20' },
      { id: 'T0840', serviceDate: DATE, start: '08:40' },
    ]));
    assert.ok(Math.abs(s.shape.length - 3111) < 15, `shape length ${String(s.shape.length)}`);

    const t = new Track(s.shape, new Date(s.tripStart('T0820').getTime() - 3 * MIN));
    t.dwell(60);
    const first = loop(s, t, s.tripStart('T0820'));
    t.dwell(60);
    await s.feed(t.fixes, { tickEveryS: 30 });
    // Back at the hotel: the last stop is arrived at once, nothing is left to be late for.
    assert.deepEqual(s.states('T0820'), { 1: 'departed', 2: 'departed', 3: 'arrived' });
    const arrived = s.store.transitions.find((x) => x.tripInstanceId === 'T0820' && x.sequence === 3 && x.state === 'arrived');
    assert.ok(arrived && arrived.at.getTime() - first.back.getTime() <= 30_000, 'arrived within 30 s of getting back');

    // Waiting at the hotel for the 08:40 trip, then the next loop.
    const t2 = new Track(s.shape, t.time);
    const second = loop(s, t2, s.tripStart('T0840'));
    t2.dwell(5 * 60);
    await s.feed(t2.fixes, { tickEveryS: 30 });

    assert.deepEqual(s.transitions('T0820'), FULL_RUN);
    const done = s.store.instance('T0820');
    assert.equal(done.status, 'completed');
    assert.ok(done.endedAt && done.endedAt.getTime() - s.tripStart('T0840').getTime() <= MIN, 'ended when the bus pulled away for the next trip');

    const next = s.store.instance('T0840');
    assert.ok(next.startedAt && Math.abs(next.startedAt.getTime() - s.tripStart('T0840').getTime()) <= MIN, 'the next trip started on schedule');
    // The bus waited at the hotel while the 08:20 trip was still running
    // (parked at its last stop), so the 08:40 trip does not know it stood
    // at its first stop: passed, not arrived (back-to-back trips, a known
    // limit apart from server#230).
    assert.deepEqual(s.transitions('T0840'), ['1:passed', '2:arrived', '2:departed', '3:arrived']);
    const arrived2 = s.store.transitions.find((x) => x.tripInstanceId === 'T0840' && x.sequence === 3 && x.state === 'arrived');
    assert.ok(arrived2 && arrived2.at.getTime() - second.back.getTime() <= 30_000, 'the next trip arrives back too');
    assert.equal(next.status, 'active', 'parked at its last stop until the bus leaves');
  });

  it('a crew-app trip on the loop pattern arrives back at the hotel too', async () => {
    const s = await Scenario.create(sannomiyaLoop([]));
    s.addLiveTrip({ id: 'L1', serviceDate: DATE, onPattern: true });
    await s.reload();
    const start = new Date('2026-12-08T00:16:00Z'); // 09:16 JST
    const t = new Track(s.shape, new Date(start.getTime() - MIN));
    t.dwell(30);
    const run = loop(s, t, start);
    t.dwell(2 * 60);
    await s.feed(t.fixes, { tickEveryS: 30 });
    // While the bus stands at the hotel, not only once it leaves.
    assert.deepEqual(s.states('L1'), { 1: 'departed', 2: 'departed', 3: 'arrived' });

    const t2 = new Track(s.shape, t.time, { startM: s.shape.length });
    t2.goTo({ x: (s.def.shape[0]?.x ?? 0) - 200, y: s.def.shape[0]?.y ?? 0 }, 15);
    await s.feed(t2.fixes, { tickEveryS: 30 });
    assert.deepEqual(s.states('L1'), { 1: 'departed', 2: 'departed', 3: 'departed' });
    const arrived = s.store.transitions.find((x) => x.tripInstanceId === 'L1' && x.sequence === 3 && x.state === 'arrived');
    assert.ok(arrived && arrived.at.getTime() - run.back.getTime() <= 30_000, 'arrived within 30 s of getting back');
    assert.equal(s.store.instance('L1').status, 'completed');
  });
});

describe('replay: the end of the route across the street from an earlier stop', () => {
  it('a bus driving into a short turnaround 20 m across the street arrives at the last stop', async () => {
    const s = await Scenario.create({
      shape: [{ x: 0, y: 0 }, { x: 900, y: 0 }, { x: 900, y: 20 }, { x: 870, y: 20 }],
      stops: [
        { sequence: 1, at: { x: 0, y: 0 }, distM: 0, arrivalOffsetS: 0, departureOffsetS: 0 },
        { sequence: 2, at: { x: 500, y: 0 }, distM: 500, arrivalOffsetS: 60, departureOffsetS: 90 },
        { sequence: 3, at: { x: 870, y: 20 }, distM: 950, arrivalOffsetS: 150, departureOffsetS: 150 },
      ],
      trips: [{ id: 'T1', serviceDate: DATE, start: '07:30' }],
    });
    const t = new Track(s.shape, new Date(s.tripStart('T1').getTime() - 30_000));
    t.dwell(35).drive(500, 25).dwell(30).drive(950, 25).dwell(60);
    await s.feed(t.fixes, { tickEveryS: 30 });
    assert.deepEqual(s.states('T1'), { 1: 'departed', 2: 'departed', 3: 'arrived' });
  });

  it('a late bus standing at that stop does not arrive at the last stop', async () => {
    // A turnaround: stop 2 at (860,0), the last stop 8 m across the street.
    const s = await Scenario.create({
      shape: [{ x: 0, y: 0 }, { x: 900, y: 0 }, { x: 900, y: 8 }, { x: 860, y: 8 }],
      stops: [
        { sequence: 1, at: { x: 0, y: 0 }, distM: 0, arrivalOffsetS: 0, departureOffsetS: 0 },
        { sequence: 2, at: { x: 860, y: 0 }, distM: 860, arrivalOffsetS: 60, departureOffsetS: 90 },
        { sequence: 3, at: { x: 860, y: 8 }, distM: 948, arrivalOffsetS: 120, departureOffsetS: 120 },
      ],
      trips: [{ id: 'T1', serviceDate: DATE, start: '07:30' }],
    });
    const t = new Track(s.shape, new Date(s.tripStart('T1').getTime() + 4 * MIN));
    t.dwell(10);
    t.drive(858, 30);
    // Dwell at stop 2, GPS jitter towards the far lane.
    t.dwell(90);
    const jitter = t.fixes.map((f, i) => (f.speedKmh === 0 && f.xy.x > 850 && i % 2 === 0 ? { ...f, xy: { x: f.xy.x, y: 5 } } : f));
    await s.feed(jitter, { tickEveryS: 30 });
    assert.equal(s.state('T1', 3), 'upcoming');
    assert.ok(s.store.instance('T1').progressM < 900);
  });
});

/**
 * Hosted demo, 2026-12-08 (server#230 reopened): the last moving fix comes
 * 20–30 m before the end and is accepted at once (not ambiguous yet); the
 * hold at the end then holds only standing fixes.
 */
describe('replay: parked at the end of the loop, no moving fix in the hold (server#230)', () => {
  /** Fixes `everyS` apart at these (metres from the end, km/h), from the track's time on. */
  function approach(s: Scenario, t: Track, everyS: number, legs: readonly (readonly [number, number])[]): Fix[] {
    let at = t.time.getTime();
    return legs.map(([fromEnd, speedKmh]) => {
      at += everyS * 1000;
      const m = s.shape.length - fromEnd;
      const course = speedKmh > 0 ? (s.shape.nearest(s.shape.pointAt(m), m - 0.5, m)?.bearing ?? null) : null;
      return { t: new Date(at), xy: s.shape.pointAt(m), speedKmh, course };
    });
  }

  it('crew app, a fix every 10 s, three standing fixes and then none: the last stop is arrived', async () => {
    const s = await Scenario.create(sannomiyaLoop([]));
    s.addLiveTrip({ id: 'L1', serviceDate: DATE, onPattern: true });
    await s.reload();
    const start = new Date('2026-12-08T01:06:00Z'); // 10:06 JST
    const t = new Track(s.shape, new Date(start.getTime() - MIN), { intervalS: 10 });
    t.dwell(60);
    const sannomiyaM = s.shape.nearest(s.def.stops[1]?.at ?? { x: 0, y: 0 })?.m ?? 0;
    t.drive(sannomiyaM, 20.4).dwell(60);
    t.drive(s.shape.length - 90, 20.4);
    // As seen on the demo: 56 m and 20 m before the hotel at 20.4 km/h, then 2 m and 0 m standing; the phone then stops sending.
    const end = approach(s, t, 10, [[56, 20.4], [20, 20.4], [2, 0], [0, 0], [0, 0]]);
    await s.feed([...t.fixes, ...end]);
    assert.deepEqual(s.states('L1'), { 1: 'departed', 2: 'departed', 3: 'arrived' });
    assert.ok(s.store.instance('L1').progressM > s.shape.length - 5);
  });

  it('demo-drive, a fix every 5 s, standing at the end: arrived, and the next trip starts on schedule', async () => {
    const s = await Scenario.create(sannomiyaLoop([
      { id: 'T0940', serviceDate: DATE, start: '09:40' },
      { id: 'T1000', serviceDate: DATE, start: '10:00' },
    ]));
    const t = new Track(s.shape, new Date(s.tripStart('T0940').getTime() - MIN));
    t.dwell(65);
    const sannomiyaM = s.shape.nearest(s.def.stops[1]?.at ?? { x: 0, y: 0 })?.m ?? 0;
    t.drive(sannomiyaM, 25).dwell(60);
    t.drive(s.shape.length - 90, 25);
    // As seen on the demo: the last moving fix accepted at 3,053 m, then standing at the hotel.
    const end = approach(s, t, 5, [[58, 25], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
    await s.feed([...t.fixes, ...end], { tickEveryS: 30 });
    assert.deepEqual(s.states('T0940'), { 1: 'departed', 2: 'departed', 3: 'arrived' });

    const last = end[end.length - 1];
    assert.ok(last);
    const t2 = new Track(s.shape, last.t);
    loop(s, t2, s.tripStart('T1000'));
    await s.feed(t2.fixes, { tickEveryS: 30 });
    assert.equal(s.store.instance('T0940').status, 'completed');
    const next = s.store.instance('T1000');
    assert.ok(next.startedAt && Math.abs(next.startedAt.getTime() - s.tripStart('T1000').getTime()) <= MIN, 'the next trip started on schedule');
  });

  it('an engine restart while the bus is parked at the end: arrived, and the next trip starts on schedule', async () => {
    const s = await Scenario.create(sannomiyaLoop([
      { id: 'T0940', serviceDate: DATE, start: '09:40' },
      { id: 'T1000', serviceDate: DATE, start: '10:00' },
    ]));
    const t = new Track(s.shape, new Date(s.tripStart('T0940').getTime() - MIN));
    t.dwell(65);
    const sannomiyaM = s.shape.nearest(s.def.stops[1]?.at ?? { x: 0, y: 0 })?.m ?? 0;
    t.drive(sannomiyaM, 25).dwell(60);
    t.drive(s.shape.length - 50, 20);
    const end = approach(s, t, 5, [[25, 20], [0, 0]]);
    await s.feed([...t.fixes, ...end], { tickEveryS: 30 });
    await s.restart();
    const parked = new Track(s.shape, end[end.length - 1]?.t ?? t.time, { startM: s.shape.length });
    parked.dwell(60);
    await s.feed(parked.fixes, { tickEveryS: 30 });
    assert.deepEqual(s.states('T0940'), { 1: 'departed', 2: 'departed', 3: 'arrived' });

    const t2 = new Track(s.shape, parked.time);
    loop(s, t2, s.tripStart('T1000'));
    await s.feed(t2.fixes, { tickEveryS: 30 });
    assert.equal(s.store.instance('T0940').status, 'completed');
    const next = s.store.instance('T1000');
    assert.ok(next.startedAt && Math.abs(next.startedAt.getTime() - s.tripStart('T1000').getTime()) <= MIN, 'the next trip started on schedule');
  });
});
