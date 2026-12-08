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
import { ORIGIN, Scenario, Track, type RouteDef, type TripDef } from './harness.ts';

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
