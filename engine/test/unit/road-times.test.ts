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
  asked: { from: XY; to: XY; avoidTolls: boolean }[] = [];
  way: (from: XY, to: XY, avoidTolls: boolean) => { line: XY[]; s: number; toll?: boolean } | 'none' | 'failed';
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
  return left === null ? null : left / 60;
}
const near = (a: number | null, b: number, off = 0.1): void => { assert.ok(a !== null && Math.abs(a - b) <= off, `${String(a)} is not about ${b}`); };

describe('drive times by road', () => {
  it('does not wait: straight line until the route is there, then the time by road', async () => {
    const all = new RoadTimes(new Roads(direct), { factors: PLAIN });
    const roads = all.trip('T', plane);
    const itin: Itinerary = { stops: [HOME, AWAY] };
    const stops: StopProgress[] = [HOME, AWAY].map((s, i) => ({ sequence: s.sequence, state: i ? 'upcoming' : 'departed', arrivedAt: null, departedAt: null, passedAt: null, eta: null }));
    const eta = (): number => ((itineraryEtas(itin, stops, HOME.point, at(0), t, roads).get(2)?.getTime() ?? 0) - T0) / 60_000;
    near(eta(), 52); // 20 km × 1.3 at 30 km/h
    await settle();
    near(eta(), 20);
    assert.deepEqual(all.metrics, { usedRoad: 1, usedStraightLine: 1 });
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
    assert.equal(none.asked.length, 1);
  });
});
