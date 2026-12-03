/**
 * server#16: a GPS course of exactly 0° means "no course" (the Android
 * emulator, Traccar when a device sends none). With a fix every 20 s the
 * movement check of server#57 has no recent fix to compare with, so a 0°
 * course on an south-bound route held the departure from a stop until the
 * next stop.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Scenario, Track } from './harness.ts';
import { EXAMPLE_M, exampleRoute } from './routes.ts';
import type { RouteDef, TripDef } from './harness.ts';

/** The example route, driven south (course 180°): 0° is as wrong as it gets. */
function southRoute(trips: TripDef[]): RouteDef {
  const def = exampleRoute(trips);
  return {
    ...def,
    shape: def.shape.map((p) => ({ x: p.y, y: -p.x })),
    stops: def.stops.map((x) => ({ ...x, at: { x: x.at.y, y: -x.at.x } })),
  };
}

const DATE = '2026-11-24';

describe('replay: GPS course 0° (server#16)', () => {
  it('a bus leaving a stop with course 0° on an south-bound route departs at once', async () => {
    const s = await Scenario.create(southRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    const start = s.tripStart('T1');
    const t = new Track(s.shape, new Date(start.getTime() - 60_000), { intervalS: 20 });
    t.dwell(80);
    t.drive(EXAMPLE_M[2] - 2, 30).dwell(60);
    const leaveAt = t.time;
    t.drive(EXAMPLE_M[3] - 2, 30).dwell(60);
    t.drive(EXAMPLE_M[4] - 2, 30);
    // Every moving fix reports 0°, whatever the direction.
    const fixes = t.fixes.map((f) => ({ ...f, course: f.speedKmh > 0 ? 0 : null }));
    await s.feed(fixes);

    assert.deepEqual(s.transitions('T1').slice(0, 6), ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed']);
    const ev = (seq: number) => s.store.instance('T1').stopEvents.find((e) => e.sequence === seq);
    const departed2 = ev(2)?.departedAt;
    const arrived3 = ev(3)?.arrivedAt;
    assert.ok(departed2 && arrived3);
    assert.ok(departed2.getTime() - leaveAt.getTime() <= 60_000, `departed stop 2 within a minute of leaving (${departed2.toISOString()})`);
    assert.ok(departed2 < arrived3);
  });
});
