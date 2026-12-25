/**
 * "N minutes before" on recorded drives of town buses (server#124): live
 * trips without planned times through the engine and the alerts, with drive
 * times by road and without. The data: fixtures/README.md.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { LonLat } from '../../src/geo/plane.ts';
import type { RouteAnswer, RouteSource } from '../../src/routing/client.ts';
import { RoadTimes } from '../../src/routing/road-times.ts';
import { readRoute } from '../../src/routing/valhalla.ts';
import { Scenario, liveFollow, type Fix } from './harness.ts';
import { exampleRoute } from './routes.ts';

type Place = [lon: number, lat: number];
/** `arrivedS`: when the bus came within 75 m of the last stop, in seconds from the start, as the fixes. */
interface Drive { day: string; start: string; arrivedS: number; stops: Place[]; fixes: [s: number, lon: number, lat: number, kmh: number][] }
interface Recorded { shape: string; maneuvers: [begin: number, end: number, time: number, highway?: 1][]; toll?: true }
const { drives, routes } = JSON.parse(readFileSync(new URL('fixtures/town-drives.json', import.meta.url), 'utf8')) as { drives: Drive[]; routes: Record<string, Recorded> };

/** Valhalla's recorded answers; no answer for a way that was not recorded (from a bus that has left the line). */
const recorded: RouteSource = {
  up: true,
  route(from: LonLat, to: LonLat, opts: { avoidTolls: boolean }): Promise<RouteAnswer> {
    const place = (p: LonLat): string => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`;
    const r = routes[`${place(from)} ${place(to)}${opts.avoidTolls ? ' no tolls' : ''}`];
    const maneuvers = r?.maneuvers.map(([begin, end, time, highway]) => ({ begin_shape_index: begin, end_shape_index: end, time, highway: highway === 1 }));
    const route = r && readRoute({ trip: { legs: [{ shape: r.shape, maneuvers }], summary: { has_toll: r.toll === true } } }, from, to);
    return Promise.resolve(route ? { kind: 'route', route } : { kind: 'failed' });
  },
};
const dead: RouteSource = { up: false, route: () => Promise.resolve({ kind: 'notAsked' }) };
const silent: RouteSource = { up: true, route: () => new Promise(() => { /* never answers */ }) };

const LEADS = [5, 10];

/** Drives one trip. `off`: minutes left when each alert came, minus the minutes it promised (positive: too early, negative: too late). */
async function run(d: Drive, source: RouteSource | null): Promise<{ off: number[]; sent: string[]; roads: RoadTimes | null }> {
  const last = d.stops.length;
  const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: LEADS.map((n) => liveFollow(`before-${n}`, 'L', last, { triggerValue: n })) });
  s.roads = source && new RoadTimes(source, { nowMs: () => s.clock.now().getTime() });
  await s.restart();
  s.addLiveTrip({ id: 'L', serviceDate: d.day, stops: d.stops.map(([lon, lat], i) => ({ sequence: i + 1, at: s.plane.toXY({ lon, lat }) })) });
  const t0 = Date.parse(d.start);
  s.clock.set(new Date(t0 - 120_000));
  await s.reload();
  await s.feed(d.fixes.map(([sec, lon, lat, speedKmh]): Fix => ({ t: new Date(t0 + sec * 1000), xy: s.plane.toXY({ lon, lat }), speedKmh })));
  const minutesLeft = (at: Date): number => (t0 + d.arrivedS * 1000 - at.getTime()) / 60_000;
  const off = s.sender.sent.flatMap((m) => {
    const n = LEADS.find((x) => m.target === `fid-before-${x}`);
    // A drive hardly longer than the alert's lead says nothing about it.
    return n === undefined || d.arrivedS / 60 < n + 2 ? [] : [minutesLeft(m.at) - n];
  });
  return { off, sent: s.sender.sent.map((m) => `${m.target} ${m.at.toISOString()}`), roads: s.roads };
}
const mean = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0) / a.length;

describe('alerts on recorded drives in towns', () => {
  it('come closer to the promised minutes with drive times by road, and are not late more often', async () => {
    const straight: number[] = [];
    const road: number[] = [];
    for (const d of drives) {
      straight.push(...(await run(d, null)).off);
      const r = await run(d, recorded);
      road.push(...r.off);
      assert.ok((r.roads?.metrics.usedRoad ?? 0) > 0);
    }
    assert.ok(road.length >= drives.length && road.length === straight.length, `${road.length} and ${straight.length} alerts`);
    const abs = (a: readonly number[]): number => mean(a.map(Math.abs));
    const late = (a: readonly number[]): number => a.filter((x) => x < -2).length;
    const text = `road: ${abs(road).toFixed(2)} min off, ${late(road)} late; straight line: ${abs(straight).toFixed(2)} min off, ${late(straight)} late; of ${road.length}`;
    assert.ok(abs(road) < abs(straight) - 0.5, text);
    assert.ok(late(road) <= late(straight), text);
  });

  it('the roads are asked for before the trip sets off', async () => {
    const d = drives[0];
    assert.ok(d);
    let asked = 0;
    await run({ ...d, fixes: [] }, { up: true, route: (...a) => { asked++; return recorded.route(...a); } });
    assert.equal(asked, d.stops.length - 1);
  });

  for (const [name, source] of [['down', dead], ['never answering', silent]] as const) {
    it(`are those of the straight line while the routing service is ${name}`, async () => {
      for (const d of drives.slice(0, 3)) {
        const r = await run(d, source);
        assert.deepEqual(r.sent, (await run(d, null)).sent);
        assert.equal(r.roads?.metrics.usedRoad, 0);
      }
    });
  }
});
