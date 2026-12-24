/**
 * Live trips without a pattern: order-aware matching along planned stops
 * (src/core/itinerary.ts). No geofence circles: only the next open stop
 * (or a skip confirmed by standing there) can be arrived at.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultThresholds } from '../../src/config.ts';
import type { ItineraryResult, ItineraryState } from '../../src/core/itinerary.ts';
import { itineraryEtas, latestArrivals, undecidedStops, updateItinerary } from '../../src/core/itinerary.ts';
import type { Itinerary, ItineraryStop, StopProgress } from '../../src/core/types.ts';
import { anyOrderStart } from '../../src/core/types.ts';
import { distance, type XY } from '../../src/geo/plane.ts';

const t = defaultThresholds;
const T0 = new Date('2026-11-28T00:00:00Z'); // 09:00 JST

function at(min: number, s = 0): Date {
  return new Date(T0.getTime() + (min * 60 + s) * 1000);
}

function itinerary(stops: { sequence: number; at: XY; arr?: Date | null; dep?: Date | null }[]): Itinerary {
  let d = 0;
  let prev: XY | null = null;
  const out: ItineraryStop[] = stops.map((s) => {
    if (prev) d += distance(prev, s.at);
    prev = s.at;
    return { sequence: s.sequence, point: s.at, lon: 0, lat: 0, plannedArrival: s.arr ?? null, plannedDeparture: s.dep ?? null, distM: d };
  });
  return { stops: out };
}

/** Feeds fixes through updateItinerary and records the stop transitions. */
class Run {
  state: ItineraryState;
  readonly log: string[] = [];
  last: ItineraryResult | null = null;
  time: Date;
  pos: XY;
  prev: XY | null = null;
  readonly itin: Itinerary;

  constructor(itin: Itinerary, start: Date, pos: XY) {
    this.itin = itin;
    this.time = start;
    this.pos = pos;
    this.state = {
      stops: itin.stops.map((s): StopProgress => ({ sequence: s.sequence, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null })),
      itinerary: { touchedSeq: null, touchedAt: null, dwell: null },
      leaveCount: 0,
      progressM: 0,
    };
  }

  fix(xy: XY, speedKmh: number, stepS = 10): this {
    this.time = new Date(this.time.getTime() + stepS * 1000);
    this.pos = xy;
    const r = updateItinerary(this.itin, this.state, { xy, at: this.time, speedKmh, prevXY: this.prev }, t);
    this.prev = xy;
    assert.ok(r.progressM >= this.state.progressM, 'progress only grows');
    for (const c of r.changes) this.log.push(`${c.sequence}:${c.to}`);
    this.state = { stops: r.stops, itinerary: r.itinerary, leaveCount: r.leaveCount, progressM: r.progressM };
    this.last = r;
    return this;
  }

  /** Straight line to `to` at `kmh`, one fix every 10 s. */
  drive(to: XY, kmh: number): this {
    const from = this.pos;
    const steps = Math.max(1, Math.ceil(distance(from, to) / ((kmh / 3.6) * 10)));
    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      this.fix({ x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f }, kmh);
    }
    return this;
  }

  /** Standing for `seconds`, GPS jitter up to `jitterM` around the current position. */
  stand(seconds: number, jitterM = 0, stepS = 10): this {
    const centre = this.pos;
    const n = Math.max(1, Math.round(seconds / stepS));
    for (let i = 0; i < n; i++) {
      const a = i * 2.3;
      this.fix({ x: centre.x + Math.cos(a) * jitterM, y: centre.y + Math.sin(a) * jitterM }, 0, stepS);
    }
    this.pos = centre;
    return this;
  }

  waitUntil(d: Date): this {
    if (d > this.time) this.time = d;
    return this;
  }

  stateOf(seq: number): string | undefined {
    return this.state.stops.find((s) => s.sequence === seq)?.state;
  }
}

// A day tour that starts and ends at the hotel (a loop: stop 1 and stop 4 are the same place).
const HOTEL = { x: 0, y: 0 };
const TEMPLE = { x: 3000, y: 0 };
const LUNCH = { x: 3000, y: 2000 };
const tour = itinerary([
  { sequence: 1, at: HOTEL, dep: at(0) },
  { sequence: 2, at: TEMPLE, arr: at(30), dep: at(180) }, // 09:30–12:00
  { sequence: 3, at: LUNCH, arr: at(195), dep: at(240) },
  { sequence: 4, at: HOTEL, arr: at(270) },
]);

describe('itinerary: order-aware stops without a shape', () => {
  it('a loop tour: the hotel at the end is not arrived at while the bus stands there in the morning', () => {
    const r = new Run(tour, at(-10), HOTEL).stand(600);
    assert.deepEqual(r.log, ['1:arrived']);
    assert.equal(r.stateOf(4), 'upcoming');
    r.drive(TEMPLE, 40).stand(60).drive(LUNCH, 40).stand(60).drive(HOTEL, 40).stand(60);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed', '4:arrived']);
    assert.equal(Math.round(r.state.progressM), 3000 + 2000 + Math.round(Math.hypot(3000, 2000)));
  });

  it('a long planned stay (09:30–12:00) stays arrived; the next stops are neither passed nor departed early', () => {
    const r = new Run(tour, at(-1), HOTEL).stand(30).drive(TEMPLE, 40);
    r.stand(150 * 60, 40, 30); // 2.5 h with 40 m GPS jitter, one fix every 30 s.
    assert.equal(r.stateOf(2), 'arrived');
    assert.equal(r.stateOf(3), 'upcoming');
    assert.equal(r.stateOf(4), 'upcoming');
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:arrived']);
    // Later stops wait for the planned departure: lunch at 12:15 as planned (15 min after 12:00).
    const etas = itineraryEtas(tour, r.state.stops, r.pos, at(60), t);
    assert.equal(etas.get(3)?.toISOString(), at(195).toISOString());
    assert.equal(etas.get(4)?.toISOString(), at(270).toISOString());
    // Leaving: departed after itineraryLeaveFixes fixes farther than itineraryLeaveM.
    r.drive(LUNCH, 40);
    assert.equal(r.stateOf(2), 'departed');
  });

  it('a later stop whose circle the bus enters first does not fire (not even by stopping at a red light there)', () => {
    // From A to B the road passes C (stop 3, after B in the plan).
    const A = { x: 0, y: 0 };
    const B = { x: 2000, y: 0 };
    const C = { x: 1000, y: 40 };
    const plan = itinerary([{ sequence: 1, at: A }, { sequence: 2, at: B }, { sequence: 3, at: C }]);
    const r = new Run(plan, T0, A).stand(30).drive({ x: 1000, y: 0 }, 30);
    r.stand(90); // Red light next to C, 90 s.
    assert.equal(r.stateOf(3), 'upcoming');
    assert.equal(r.stateOf(2), 'upcoming');
    r.drive(B, 30).stand(60);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:arrived']);
    r.drive(C, 30).stand(60);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived']);
  });

  it('a revisit is not arrived at early, even after standing there long, before its planned time', () => {
    // Out and back past the hotel: the bus waits at the hotel again (11:00) on the way to lunch; the hotel is stop 4 at 13:30.
    const plan = itinerary([
      { sequence: 1, at: HOTEL, dep: at(0) },
      { sequence: 2, at: TEMPLE, arr: at(30), dep: at(90) },
      { sequence: 3, at: { x: -3000, y: 0 }, arr: at(150), dep: at(240) },
      { sequence: 4, at: HOTEL, arr: at(270) },
    ]);
    const r = new Run(plan, at(-1), HOTEL).stand(30).drive(TEMPLE, 40).stand(60).drive(HOTEL, 40);
    r.stand(600); // 10 min at the hotel at about 10:00: longer than itinerarySkipDwellS.
    assert.equal(r.stateOf(4), 'upcoming');
    assert.equal(r.stateOf(3), 'upcoming');
  });

  it('driving past the next stop without stopping: passed when the bus has left it, at the time it was there', () => {
    const A = { x: 0, y: 0 };
    const B = { x: 1000, y: 0 };
    const C = { x: 2000, y: 0 };
    const plan = itinerary([{ sequence: 1, at: A }, { sequence: 2, at: B }, { sequence: 3, at: C }]);
    const r = new Run(plan, T0, A).stand(30).drive({ x: 1000, y: 0 }, 30);
    const atB = r.time;
    assert.equal(r.stateOf(2), 'upcoming', 'not passed while the bus is there');
    r.drive({ x: 1100, y: 0 }, 30);
    assert.equal(r.stateOf(2), 'upcoming', 'not passed within itineraryLeaveM');
    r.drive({ x: 1600, y: 0 }, 30);
    assert.equal(r.stateOf(2), 'passed');
    const passedAt = r.state.stops[1]?.passedAt?.getTime() ?? 0;
    assert.ok(passedAt >= atB.getTime() && passedAt <= atB.getTime() + 30_000, 'passed_at: when the bus was last near the stop');
    r.drive(C, 30).stand(20);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:passed', '3:arrived']);
  });

  it('several stops driven past in a row, then standing at the next ones: each passed in turn, then arrived (no deadlock)', () => {
    const plan = itinerary([0, 1, 2, 3, 4, 5].map((k) => ({ sequence: k + 1, at: { x: k * 1000, y: 0 } })));
    const r = new Run(plan, T0, { x: 0, y: 0 });
    r.fix({ x: 0, y: 0 }, 30).drive({ x: 3000, y: 0 }, 30).stand(600).drive({ x: 4000, y: 0 }, 30).stand(600).drive({ x: 5000, y: 0 }, 30).stand(600);
    assert.deepEqual(r.log, ['1:passed', '2:passed', '3:passed', '4:arrived', '4:departed', '5:arrived', '5:departed', '6:arrived']);
    assert.equal(Math.round(r.state.progressM), 5000);
  });

  it('stops closer together than itineraryLeaveM: driving past the first, the second takes over once the bus is nearer to it', () => {
    const plan = itinerary([{ sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: { x: 1000, y: 0 } }, { sequence: 3, at: { x: 1100, y: 0 } }]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(20).drive({ x: 1100, y: 0 }, 20).stand(20);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:passed', '3:arrived']);
  });

  it('a stop staff insert before the stop the bus is at: no error; closed (passed) when the bus leaves', () => {
    const plan = itinerary([{ sequence: 10, at: { x: 0, y: 0 } }, { sequence: 20, at: { x: 1000, y: 0 } }, { sequence: 30, at: { x: 2000, y: 0 } }]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(20).drive({ x: 1000, y: 0 }, 30).stand(60);
    assert.equal(r.stateOf(20), 'arrived');
    // Stop 15 inserted between 10 and 20 (alignStops adds it as upcoming).
    const withInsert = itinerary([
      { sequence: 10, at: { x: 0, y: 0 } }, { sequence: 15, at: { x: 500, y: 300 } }, { sequence: 20, at: { x: 1000, y: 0 } }, { sequence: 30, at: { x: 2000, y: 0 } },
    ]);
    const [s10, s20, s30] = r.state.stops;
    assert.ok(s10 && s20 && s30);
    const r2 = new Run(withInsert, r.time, r.pos);
    r2.state = { ...r.state, stops: [s10, { sequence: 15, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null }, s20, s30] };
    r2.stand(600);
    assert.equal(r2.stateOf(20), 'arrived');
    assert.equal(r2.stateOf(15), 'upcoming');
    r2.drive({ x: 2000, y: 0 }, 30).stand(20);
    assert.deepEqual(r2.log, ['15:passed', '20:departed', '30:arrived']);
  });

  it('a pick-up planned at the drop-off place: arrived there once its planned time has come', () => {
    const plan = itinerary([
      { sequence: 1, at: HOTEL, dep: at(0) },
      { sequence: 2, at: TEMPLE, arr: at(30), dep: at(30) }, // Drop-off.
      { sequence: 3, at: { x: 3010, y: 0 }, arr: at(120) }, // Pick-up, 10 m away.
      { sequence: 4, at: HOTEL, arr: at(150) },
    ]);
    const r = new Run(plan, at(-1), HOTEL).stand(30).drive(TEMPLE, 40).stand(60);
    assert.equal(r.stateOf(2), 'arrived');
    r.waitUntil(at(60)).stand(65 * 60, 20, 30);
    assert.equal(r.stateOf(3), 'arrived');
    assert.equal(r.stateOf(2), 'departed');
    const pickUp = r.state.stops[2]?.arrivedAt?.getTime() ?? 0;
    assert.ok(pickUp >= at(120).getTime() && pickUp < at(121).getTime());
  });

  it('a loop tour waiting at the hotel: the hotel at the end is not skipped to (untimed, or within an hour of its time)', () => {
    const untimed = itinerary([{ sequence: 1, at: HOTEL }, { sequence: 2, at: { x: 5000, y: 0 } }, { sequence: 3, at: HOTEL }]);
    const r = new Run(untimed, T0, HOTEL).stand(20 * 60);
    assert.deepEqual(r.log, ['1:arrived']);
    const timed = itinerary([{ sequence: 1, at: HOTEL, dep: at(0) }, { sequence: 2, at: { x: 3000, y: 0 }, arr: at(15) }, { sequence: 3, at: HOTEL, arr: at(45) }]);
    const r2 = new Run(timed, at(-14), HOTEL).stand(14 * 60);
    assert.deepEqual(r2.log, ['1:arrived']);
  });

  it('a drive-by stop next to the stop the bus stood at: passed after the bus left both (not lost)', () => {
    const plan = itinerary([{ sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: { x: 100, y: 0 } }, { sequence: 3, at: { x: 3000, y: 0 } }]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(60).drive({ x: 1000, y: 0 }, 30);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:passed']);
    const s = r.state.stops;
    assert.ok((s[1]?.passedAt?.getTime() ?? 0) >= (s[0]?.departedAt?.getTime() ?? Infinity), 'passed after the departure before it');
  });

  it('drive-bys no fix came near (60 km/h, 10 s fixes): passed once the bus is beyond them; no freeze', () => {
    const plan = itinerary([
      { sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: { x: 1083, y: 40 } }, { sequence: 3, at: { x: 3000, y: 0 } },
      { sequence: 4, at: { x: 5000, y: 0 } }, { sequence: 5, at: { x: 9000, y: 0 } },
    ]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(30).drive({ x: 9000, y: 0 }, 60).stand(60);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:passed', '3:passed', '4:passed', '5:arrived']);
  });

  it('a later stop whose circle is entered on the way to the next stop, driving through: nothing (the bus is not beyond the next stop)', () => {
    const plan = itinerary([{ sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: { x: 2000, y: 0 } }, { sequence: 3, at: { x: 1000, y: 40 } }]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(30).drive({ x: 1500, y: 0 }, 60);
    assert.deepEqual(r.log, ['1:arrived', '1:departed']);
  });

  it('a timed stop far ahead can be skipped to after a GPS gap (standing there, close to its planned time)', () => {
    const plan = itinerary([0, 1, 2, 3, 4].map((k) => ({ sequence: k + 1, at: { x: k * 1000, y: k === 0 ? 0 : 800 }, arr: at(k * 10) })));
    const r = new Run(plan, at(-1), { x: 0, y: 0 }).stand(20);
    r.waitUntil(at(38)).fix({ x: 4000, y: 800 }, 0).stand(200);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:passed', '3:passed', '4:passed', '5:arrived']);
  });

  it('skipping a stop the bus never came near: only after standing at the later one itinerarySkipDwellS', () => {
    const A = { x: 0, y: 0 };
    const B = { x: 1000, y: 1500 }; // Off the way.
    const C = { x: 2000, y: 0 };
    const plan = itinerary([{ sequence: 1, at: A }, { sequence: 2, at: B }, { sequence: 3, at: C }]);
    const r = new Run(plan, T0, A).stand(30).drive(C, 30);
    r.stand(170);
    assert.equal(r.stateOf(3), 'upcoming');
    const standingSince = new Date(r.time.getTime() - 160_000);
    r.stand(20);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '2:passed', '3:arrived']);
    const c = r.state.stops.find((s) => s.sequence === 3);
    assert.equal(c?.arrivedAt?.toISOString(), standingSince.toISOString(), 'arrived since the bus stood there');
  });

  it('a stop more than itinerarySkipStops after the next open stop is never skipped to', () => {
    const p = (x: number): XY => ({ x, y: 1000 }); // Off the road.
    const plan = itinerary([
      { sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: p(1000) }, { sequence: 3, at: p(2000) },
      { sequence: 4, at: p(3000) }, { sequence: 5, at: { x: 5000, y: 0 } },
    ]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(30).drive({ x: 5000, y: 0 }, 50).stand(600);
    assert.equal(r.stateOf(5), 'upcoming');
  });

  it('progress: straight-line distance along the planned stops, projected onto the current leg', () => {
    const plan = itinerary([{ sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: { x: 1000, y: 0 } }, { sequence: 3, at: { x: 1000, y: 1000 } }]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(20);
    r.fix({ x: 0, y: 100 }, 30);
    assert.equal(r.state.progressM, 0, 'at the first stop until the bus has left it');
    r.drive({ x: 300, y: 200 }, 30).fix({ x: 400, y: 200 }, 30); // Off the straight line: projected.
    assert.equal(r.stateOf(1), 'departed');
    assert.equal(Math.round(r.state.progressM), 400);
    r.fix({ x: 300, y: 0 }, 30); // Backwards: progress keeps its value.
    assert.equal(Math.round(r.state.progressM), 400);
    r.drive({ x: 1000, y: 0 }, 30).stand(20);
    assert.equal(Math.round(r.state.progressM), 1000);
  });

  it('ETAs without planned times: straight-line distance × detour factor at itinerarySpeedKmh', () => {
    const plan = itinerary([{ sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: { x: 3000, y: 0 } }, { sequence: 3, at: { x: 3000, y: 3000 } }]);
    const r = new Run(plan, T0, { x: 0, y: 0 }).stand(20).drive({ x: 1000, y: 0 }, 30);
    const etas = itineraryEtas(plan, r.state.stops, r.pos, r.time, t);
    const s2 = ((etas.get(2)?.getTime() ?? 0) - r.time.getTime()) / 1000;
    const s3 = ((etas.get(3)?.getTime() ?? 0) - r.time.getTime()) / 1000;
    assert.equal(Math.round(s2), Math.round((2000 * 1.3) / (30 / 3.6)));
    assert.equal(Math.round(s3 - s2), Math.round((3000 * 1.3) / (30 / 3.6)));
    assert.equal(etas.has(1), false);
  });

  it('ETAs with planned times: the planned leg time, in proportion to the distance left', () => {
    const r = new Run(tour, at(-1), HOTEL).stand(30);
    // Halfway to the temple: the planned leg is 30 min, half of it is left.
    r.drive({ x: 1500, y: 0 }, 40);
    const etas = itineraryEtas(tour, r.state.stops, r.pos, r.time, t);
    assert.equal(etas.get(2)?.toISOString(), new Date(r.time.getTime() + 15 * 60_000).toISOString());
    // The bus then waits for the planned departure at 12:00.
    assert.equal(etas.get(3)?.toISOString(), at(195).toISOString());
  });
});

describe('itinerary: the last stops in any order (server#120)', () => {
  const START = { x: 0, y: 0 };
  const EAST = { x: 5000, y: 0 };
  const NORTH = { x: 5000, y: 3000 };
  const WEST = { x: 1000, y: 3000 };
  const plan: Itinerary = {
    ...itinerary([{ sequence: 1, at: START }, { sequence: 2, at: EAST }, { sequence: 3, at: NORTH }, { sequence: 4, at: WEST }]),
    anyOrderFrom: 1,
  };

  it('three stops in the reverse of the plan: each arrived and departed once, none passed', () => {
    const r = new Run(plan, at(0), START);
    r.stand(20).drive(WEST, 30).stand(60).drive(NORTH, 30).stand(60).drive(EAST, 30).stand(60).drive({ x: 8000, y: 0 }, 30);
    assert.deepEqual(r.log, ['1:arrived', '1:departed', '4:arrived', '4:departed', '3:arrived', '3:departed', '2:arrived', '2:departed']);
  });

  it('a red light shorter than itineraryAnyOrderDwellS next to a stop is no arrival, a stay of that length is, from its beginning', () => {
    const r = new Run(plan, at(0), START);
    r.stand(20).drive({ x: 4950, y: 0 }, 30).stand(10).drive({ x: 5000, y: 1000 }, 30);
    assert.equal(r.stateOf(2), 'upcoming');
    r.drive(NORTH, 30);
    const from = r.time;
    r.stand(40);
    assert.equal(r.stateOf(3), 'arrived');
    const arrivedAt = r.state.stops.find((s) => s.sequence === 3)?.arrivedAt;
    assert.ok(arrivedAt && arrivedAt.getTime() - from.getTime() <= 10_000);
  });

  it('a short stay seen only from its first and a later moving fix near the stop counts too', () => {
    const r = new Run(plan, at(0), START);
    r.stand(20).drive(EAST, 30).fix(EAST, 0).fix({ x: 5000, y: 50 }, 20, 40);
    assert.equal(r.stateOf(2), 'arrived');
  });

  it('the stops before them stay in order: near one of the last stops first does nothing', () => {
    const ordered: Itinerary = { ...plan, anyOrderFrom: 2 };
    const r = new Run(ordered, at(0), START);
    r.stand(20).drive(NORTH, 30).stand(60);
    assert.deepEqual(r.log, ['1:arrived', '1:departed']);
    // Standing there long enough skips the stop before, as without the mark; the other one stays open.
    r.stand(180);
    assert.deepEqual(r.log.slice(2), ['2:passed', '3:arrived']);
    assert.equal(r.stateOf(4), 'upcoming');
  });

  it('the last open one is a next stop like any other: driven past, it is passed', () => {
    const r = new Run({ ...plan, anyOrderFrom: 2 }, at(0), START);
    r.stand(20).drive(EAST, 30).stand(20).drive(WEST, 30).stand(60).drive(NORTH, 40).drive({ x: 9000, y: 3000 }, 40);
    assert.deepEqual(r.log.slice(4), ['4:arrived', '4:departed', '3:passed']);
  });

  it('undecided while two or more are open; the latest arrival counts the others first', () => {
    const r = new Run(plan, at(0), START);
    r.stand(20);
    assert.deepEqual(undecidedStops(plan, r.state.stops, t), [2, 3, 4]);
    assert.equal(itineraryEtas(plan, r.state.stops, r.pos, r.time, t).size, 0);
    r.drive(WEST, 30).stand(60).drive(NORTH, 30).stand(60);
    assert.deepEqual(undecidedStops(plan, r.state.stops, t), []);
    assert.deepEqual([...itineraryEtas(plan, r.state.stops, r.pos, r.time, t).keys()], [2]);
    assert.equal(latestArrivals(plan, r.state.stops, r.pos, r.time, t).size, 0);

    const two: Itinerary = { ...plan, anyOrderFrom: 2 };
    const q = new Run(two, at(0), START).stand(20).drive(EAST, 30).stand(30);
    const latest = latestArrivals(two, q.state.stops, q.pos, q.time, t);
    const s = (seq: number): number => ((latest.get(seq)?.getTime() ?? 0) - q.time.getTime()) / 1000;
    // East → west (5 km) → north (4 km), and east → north (3 km) → west (4 km); × 1.3 at 30 km/h.
    assert.equal(Math.round(s(3)), Math.round((9000 * 1.3) / (30 / 3.6)));
    assert.equal(Math.round(s(4)), Math.round((7000 * 1.3) / (30 / 3.6)));
  });

  it('marks count only at the end of the plan, for two stops or more, never for the first stop', () => {
    const from = (marks: string) => anyOrderStart(Array.from({ length: marks.length }, (_, i) => ({ anyOrder: marks[i] === 'x' })));
    assert.equal(from('--xx'), 2);
    assert.equal(from('x-xx'), 2);
    assert.equal(from('xxx'), 1);
    assert.equal(from('---x'), undefined);
    assert.equal(from('-xx-'), undefined);
    assert.equal(from('----'), undefined);
    assert.equal(from(''), undefined);
  });
});
