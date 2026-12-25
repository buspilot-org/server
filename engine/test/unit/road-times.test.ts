/** Drive times by road for legs without planned times (server#124): the lines, the pace, and the straight line whenever there is none. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultThresholds } from '../../src/config.ts';
import { itineraryEtas } from '../../src/core/itinerary.ts';
import type { Itinerary, ItineraryStop, StopProgress } from '../../src/core/types.ts';
import { LocalPlane, type LonLat, type XY } from '../../src/geo/plane.ts';
import type { RouteAnswer, RouteSource } from '../../src/routing/client.ts';
import { RoadTimes, type RoadFactors, type TripRoads } from '../../src/routing/road-times.ts';
import { readRoute } from '../../src/routing/valhalla.ts';
import { answer } from '../valhalla.ts';

const t = defaultThresholds;
const plane = new LocalPlane({ lon: 135, lat: 34.7 });
/** Easy numbers: roads as Valhalla says, unless a test says otherwise. */
const PLAIN: Partial<RoadFactors> = { ordinary: 1, expressway: 1, paceWindowS: 600, paceWeightS: 600, paceAheadS: 1e9, maxStandS: 120 };
const T0 = Date.parse('2026-12-25T06:00:00Z');
const at = (s: number): Date => new Date(T0 + s * 1000);

const stop = (sequence: number, point: XY, planned: { arr?: Date; dep?: Date } = {}): ItineraryStop => ({
  sequence, point, ...plane.toLonLat(point), plannedArrival: planned.arr ?? null, plannedDeparture: planned.dep ?? null, distM: 0,
});
const HOME = stop(1, { x: 0, y: 0 });
const AWAY = stop(2, { x: 20_000, y: 0 });

/** Roads along points in metres at a speed; `toll`: its other way. Counts what is asked. */
class Roads implements RouteSource {
  up = true;
  asked: { from: XY; to: XY; avoidTolls: boolean }[] = [];
  way: (from: XY, to: XY, avoidTolls: boolean) => { line: XY[]; s: number; toll?: boolean } | 'none' | 'failed' | 'notAsked';
  constructor(way: Roads['way']) { this.way = way; }
  route(from: LonLat, to: LonLat, opts: { avoidTolls: boolean }): Promise<RouteAnswer> {
    const [a, b] = [plane.toXY(from), plane.toXY(to)];
    this.asked.push({ from: a, to: b, avoidTolls: opts.avoidTolls });
    const w = this.way(a, b, opts.avoidTolls);
    if (typeof w === 'string') return Promise.resolve({ kind: w });
    const route = readRoute(JSON.parse(answer(w.line.map((p) => plane.toLonLat(p)), [{ to: w.line.length - 1, time: w.s }], { has_toll: w.toll === true })), from, to);
    assert.ok(route);
    return Promise.resolve({ kind: 'route', route });
  }
}
/** 20 km in 20 minutes on a straight road. */
const direct: Roads['way'] = (a, b) => ({ line: [a, b], s: Math.hypot(b.x - a.x, b.y - a.y) / (20_000 / 1200) });
const settle = (): Promise<void> => new Promise((r) => { setImmediate(r); });

/** Minutes to AWAY after a fix, once answers are there. */
async function fix(roads: TripRoads, x: number, s: number, y = 0): Promise<number | null> {
  roads.toNext(HOME, AWAY, { x, y }, at(s));
  await settle();
  const left = roads.toNext(HOME, AWAY, { x, y }, at(s));
  return typeof left === 'number' ? left / 60 : null;
}
const near = (a: number | null, b: number, off = 0.1): void => { assert.ok(a !== null && Math.abs(a - b) <= off, `${String(a)} is not about ${b}`); };

describe('drive times by road', () => {
  it('does not wait: no time for a moment, the straight line after it, the time by road once the route is there', async () => {
    let now = 0;
    const source = new Roads(direct);
    let answer: () => void = () => undefined;
    const waits = new Promise<void>((r) => { answer = r; });
    const real = source.route.bind(source);
    source.route = async (...a) => { await waits; return real(...a); };
    const all = new RoadTimes(source, { factors: PLAIN, nowMs: () => now });
    const roads = all.trip('T', plane);
    const itin: Itinerary = { stops: [HOME, AWAY] };
    const stops: StopProgress[] = [HOME, AWAY].map((s, i) => ({ sequence: s.sequence, state: i ? 'upcoming' : 'departed', arrivedAt: null, departedAt: null, passedAt: null, eta: null }));
    const eta = (): number | null => { const e = itineraryEtas(itin, stops, HOME.point, at(0), t, roads).get(2); return e ? (e.getTime() - T0) / 60_000 : null; };
    assert.equal(eta(), null);
    source.up = false;
    near(eta(), 52); // down: 20 km × 1.3 at 30 km/h at once
    source.up = true;
    now = 5001;
    near(eta(), 52);
    answer();
    await settle();
    near(eta(), 20);
    assert.deepEqual(all.metrics, { usedRoad: 1, usedStraightLine: 2 });
  });

  it('planned times stay, and nothing is asked for them', () => {
    const source = new Roads(direct);
    const plan = [stop(1, HOME.point, { dep: at(0) }), stop(2, AWAY.point, { arr: at(3000) })];
    const stops: StopProgress[] = plan.map((s, i) => ({ sequence: s.sequence, state: i ? 'upcoming' : 'departed', arrivedAt: null, departedAt: null, passedAt: null, eta: null }));
    const etas = itineraryEtas({ stops: plan }, stops, HOME.point, at(0), t, new RoadTimes(source).trip('T', plane));
    assert.equal(etas.get(2)?.getTime(), at(3000).getTime());
    assert.equal(source.asked.length, 0);
  });

  it('one request a leg, however many fixes and trips', async () => {
    const source = new Roads(direct);
    const all = new RoadTimes(source, { factors: PLAIN });
    for (const id of ['A', 'B']) for (let i = 0; i < 50; i++) await fix(all.trip(id, new LocalPlane(plane.origin)), i * 80, i * 5);
    assert.equal(source.asked.length, 1);
  });

  it('a slow bus gets a later time, a fast one never less than the empty road', async () => {
    const slow = new RoadTimes(new Roads(direct), { factors: PLAIN }).trip('T', plane);
    let left: number | null = null;
    for (let s = 0; s <= 600; s += 10) left = await fix(slow, s * 8.33, s); // half as fast
    near(left, 15 * (1200 / 900), 0.3);
    const fast = new RoadTimes(new Roads(direct), { factors: { ...PLAIN, ordinary: 1.5 } }).trip('T', plane);
    near(await fix(fast, 0, 0), 30);
    for (let s = 10; s <= 600; s += 10) left = await fix(fast, s * 25, s);
    near(left, 5);
  });

  it('a rest stop does not make the way ahead slow', async () => {
    const roads = new RoadTimes(new Roads(direct), { factors: PLAIN }).trip('T', plane);
    for (let s = 0; s <= 300; s += 10) await fix(roads, s * 16.67, s);
    let left: number | null = null;
    for (let s = 310; s <= 1500; s += 10) left = await fix(roads, 5000, s);
    near(left, 15); // it would be 30 if standing counted
  });

  it('with and without tolls: the time of the line the bus drives', async () => {
    const north = [HOME.point, { x: 1000, y: 0 }, { x: 5000, y: 3000 }, AWAY.point];
    const source = new Roads((a, b, avoid) => (avoid ? { line: north, s: 2400 } : { ...direct(a, b, false) as { line: XY[]; s: number }, toll: true }));
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    near(await fix(roads, 0, 0), 20);
    for (let i = 1; i <= 10; i++) await fix(roads, i * 100, i * 6);
    for (let i = 1; i <= 4; i++) await fix(roads, 1000 + i * 200, 60 + i * 12, i * 150);
    const left = await fix(roads, 2000, 120, 750);
    assert.ok(left !== null && left > 30, String(left));
    assert.equal(source.asked.length, 2, 'both ways once; the bus is not routed again');
  });

  it('off every line: routed again from the bus, not with every fix', async () => {
    const source = new Roads(direct);
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    await fix(roads, 0, 0);
    assert.notEqual(await fix(roads, 1000, 60, 300), null, 'one fix aside changes nothing');
    await fix(roads, 1000, 70, 600);
    near(await fix(roads, 1000, 80, 900), 19, 1);
    assert.deepEqual(source.asked.map((q) => Math.round(q.from.y / 10) * 10), [0, 900]);
    for (let i = 0; i < 10; i++) await fix(roads, 1000, 90 + i * 5, 2000 + i * 200);
    assert.ok(source.asked.length <= 3);
  });

  /** 20 km of road round a bay in 30 minutes; the stop is 4 km away across the water. */
  const BAY = stop(2, { x: 0, y: 4000 });
  const bay: Roads['way'] = (a, b) => ({ line: [a, { x: 8000, y: a.y }, { x: 8000, y: b.y }, b], s: (16_000 - 2 * a.x + 4000) / 11.1 });
  const bayLeft = (r: TripRoads, x: number, s: number, y = 0): number | null => { const v = r.toNext(HOME, BAY, { x, y }, at(s)); return v === 'soon' ? null : v; };

  it('off the line, the last time counts down until the new route is there: no sudden straight line', async () => {
    const source = new Roads(bay);
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    bayLeft(roads, 0, 0);
    await settle();
    const before = bayLeft(roads, 0, 0);
    assert.ok(before !== null && before > 1700);
    let answer: () => void = () => undefined;
    const waits = new Promise<void>((r) => { answer = r; });
    const real = source.route.bind(source);
    source.route = async (...a) => { await waits; return real(...a); };
    for (let i = 1; i <= 8; i++) {
      const left = bayLeft(roads, i * 100, i * 10, 200);
      assert.ok(left !== null && Math.abs(left - (before - i * 10)) < 60, `${String(left)} at fix ${i}`);
    }
    answer();
    await settle();
    const left = bayLeft(roads, 900, 90, 200);
    assert.ok(left !== null && left > 1500, String(left));
    // No answer at all: still no sudden change, but not for ever.
    source.way = () => 'failed';
    for (let s = 100; s <= 380; s += 10) {
      const last = bayLeft(roads, 1000, s, 1500);
      assert.ok(last !== null && last > left - 140, `${String(last)} at ${s} s`);
      await settle();
    }
    assert.equal(bayLeft(roads, 1000, 430, 1500), null, 'the straight line after 5 minutes');
  });

  it('parked beside the road: asked once, and the time stays', async () => {
    const source = new Roads((a, b) => ({ ...direct({ x: a.x, y: 0 }, b, false) as { line: XY[]; s: number } }));
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    await fix(roads, 0, 0);
    await fix(roads, 5000, 300);
    for (let s = 310; s < 2700; s += 10) near(await fix(roads, 5000, s, 200), 16.5, 2);
    assert.equal(source.asked.length, 2);
    near(await fix(roads, 5200, 2720), 14.8, 1);
  });

  it('comes back to its line after an outage', async () => {
    const source = new Roads(direct);
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    await fix(roads, 0, 0);
    source.way = () => 'failed';
    for (let s = 10; s <= 3000; s += 10) await fix(roads, 500, s, 2000);
    assert.equal(await fix(roads, 500, 3010, 2000), null);
    assert.notEqual(await fix(roads, 1000, 3020), null);
  });

  it('out and back on the same road: at the start of the line, not at its end', async () => {
    const roads = new RoadTimes(new Roads((a, b) => ({ line: [a, { x: 6000, y: 0 }, { x: 6000, y: 15 }, b], s: 1080 })), { factors: PLAIN }).trip('T', plane);
    const near4 = stop(2, { x: 300, y: 15 });
    const left = async (x: number, y: number, s: number): Promise<number> => {
      roads.toNext(HOME, near4, { x, y }, at(s));
      await settle();
      return Number(roads.toNext(HOME, near4, { x, y }, at(s)));
    };
    assert.ok(await left(400, 9, 0) > 900);
    assert.ok(await left(600, 12, 20) > 900);
  });

  it('out and back: a long gap does not put the bus on the way back', async () => {
    const roads = new RoadTimes(new Roads((a, b) => ({ line: [a, { x: 8000, y: 0 }, { x: 8000, y: 15 }, b], s: 1920 })), { factors: PLAIN }).trip('T', plane);
    const back = stop(2, { x: 0, y: 15 });
    const left = async (x: number, y: number, s: number): Promise<number> => {
      roads.toNext(HOME, back, { x, y }, at(s));
      await settle();
      return Number(roads.toNext(HOME, back, { x, y }, at(s)));
    };
    await left(0, 0, 0);
    await left(100, 0, 10);
    assert.ok(await left(2500, 9, 610) > 1500);
  });

  it('a silence just after leaving the line does not run the time down', async () => {
    const source = new Roads(bay);
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    bayLeft(roads, 0, 0);
    await settle();
    const before = Number(bayLeft(roads, 0, 0));
    source.way = () => 'failed';
    bayLeft(roads, 100, 10, 200);
    bayLeft(roads, 100, 20, 250);
    near(bayLeft(roads, 100, 1210, 300), before - 120, 5);
  });

  it('on the way to the first stop: no time until the way from the bus is there', async () => {
    const source = new Roads(direct);
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    assert.equal(roads.toNext(undefined, AWAY, { x: 0, y: 0 }, at(0)), 'soon');
    await settle();
    near(roads.toNext(undefined, AWAY, { x: 100, y: 0 }, at(6)) as number / 60, 19.9);
  });

  it('only the very first answer is waited for, not every new try', async () => {
    for (const kind of ['none', 'failed', 'notAsked'] as const) {
      let now = T0;
      const all = new RoadTimes(new Roads(() => kind), { factors: PLAIN, nowMs: () => now });
      const roads = all.trip('T', plane);
      let soon = 0;
      for (let s = 0; s <= 900; s += 10) {
        now = T0 + s * 1000;
        if (s % 30 === 0) all.keepOnly(() => true);
        if (roads.toNext(HOME, AWAY, { x: 0, y: 500 }, at(s)) === 'soon') soon++;
        await settle();
      }
      assert.ok(soon <= 2, `${soon} positions without a time (${kind})`);
    }
  });

  it('a route already known stays while the service cannot be asked', async () => {
    let now = T0;
    const source = new Roads(direct);
    const all = new RoadTimes(source, { factors: PLAIN, nowMs: () => now });
    all.leg(HOME, AWAY);
    await settle();
    source.way = () => 'notAsked';
    now += 25 * 3600_000; // old enough to be asked for again
    all.leg(HOME, AWAY);
    await settle();
    now += 30_000;
    all.keepOnly(() => true);
    assert.equal(all.leg(HOME, AWAY)?.length, 1);
  });

  it('no way between the stops is known: no position is without a time after a departure', async () => {
    const stops = [0, 1, 2, 3, 4, 5].map((i) => stop(i + 1, { x: i * 5000, y: 0 }));
    const all = new RoadTimes(new Roads(() => 'none'), { factors: PLAIN, nowMs: () => T0 });
    all.prepare(stops);
    await settle();
    const roads = all.trip('T', plane);
    for (const [i, to] of stops.entries()) {
      const from = stops[i - 1];
      if (!from) continue;
      for (let s = 0; s < 60; s += 10) {
        assert.equal(roads.toNext(from, to, { x: from.point.x + s * 10, y: 0 }, at(i * 600 + s)), null);
        await settle();
      }
    }
  });

  it('legs that could not be asked for are asked for again ahead, also when the list is nearly full', async () => {
    let now = T0;
    const source = new Roads(() => 'notAsked');
    const all = new RoadTimes(source, { nowMs: () => now });
    const trips = Array.from({ length: 90 }, (_, n) => Array.from({ length: 12 }, (_, i) => stop(i + 1, { x: i * 1000, y: n * 1000 })));
    const tick = async (): Promise<void> => { all.keepOnly(() => true); for (const stops of trips) all.prepare(stops); await settle(); now += 30_000; };
    await tick();
    source.way = direct;
    await tick();
    const known = trips.filter(([a, b]) => a && b && all.leg(a, b)?.length === 1).length;
    assert.equal(known, 90);
  });

  it('forgets legs that were never answered, so that others can be prepared', async () => {
    let now = 0;
    const source = new Roads(() => 'notAsked');
    const all = new RoadTimes(source, { nowMs: () => now });
    all.prepare(Array.from({ length: 1000 }, (_, i) => stop(i + 1, { x: i * 100, y: 0 })));
    await settle();
    now = 700_000;
    all.keepOnly(() => false);
    source.way = direct;
    source.asked = [];
    all.prepare([HOME, AWAY]);
    assert.equal(source.asked.length, 1);
  });

  it('a rest stop without positions does not make the way ahead slow', async () => {
    const roads = new RoadTimes(new Roads(direct), { factors: PLAIN }).trip('T', plane);
    for (let s = 0; s <= 300; s += 10) await fix(roads, s * 16.67, s);
    near(await fix(roads, 5200, 1500), 17.5, 0.3); // 43 if all of it counted
  });

  it('single fixes beside the line do not make the bus fast', async () => {
    const roads = new RoadTimes(new Roads(direct), { factors: { ...PLAIN, ordinary: 1.5 } }).trip('T', plane);
    let left: number | null = null;
    for (let i = 0; i <= 60; i++) left = await fix(roads, i * 111, i * 10, i % 2 ? 100 : 0); // as expected
    near(left, 20, 0.3);
  });

  it('prepare: legs without planned times are known before the first position', async () => {
    const source = new Roads(direct);
    const all = new RoadTimes(source, { factors: PLAIN });
    all.prepare([HOME, AWAY, stop(3, { x: 20_000, y: 9000 }, { arr: at(0), dep: at(60) }), stop(4, { x: 30_000, y: 9000 }, { arr: at(900) })]);
    await settle();
    assert.equal(source.asked.length, 2);
    near(Number(all.trip('T', plane).toNext(HOME, AWAY, HOME.point, at(0))) / 60, 20);
  });

  it('not asked (the service was down): asked again at the next position', async () => {
    const source = new Roads(() => 'notAsked');
    const roads = new RoadTimes(source, { factors: PLAIN }).trip('T', plane);
    assert.equal(await fix(roads, 0, 0), null);
    source.way = direct;
    await fix(roads, 0, 1);
    near(await fix(roads, 0, 2), 20);
  });

  it('no route or no answer: the straight line, and a failed leg is asked for again after a minute', async () => {
    let now = 0;
    const source = new Roads(() => 'failed');
    const all = new RoadTimes(source, { factors: PLAIN, nowMs: () => now });
    const roads = all.trip('T', plane);
    for (let s = 0; s < 50; s += 5) assert.equal(await fix(roads, 0, s), null);
    assert.equal(source.asked.length, 1);
    now = 61_000;
    source.way = direct;
    near(await fix(roads, 0, 61), 20);
    const none = new Roads(() => 'none');
    const r = new RoadTimes(none, { factors: PLAIN }).trip('T', plane);
    for (let s = 0; s < 500; s += 5) assert.equal(await fix(r, 0, s), null);
    assert.ok(none.asked.length <= 10, 'the leg once, and from where the bus is once a minute');
  });
});
