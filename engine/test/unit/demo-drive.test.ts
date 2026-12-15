import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPath, buildPlan, distAt, lateSeconds, parseLineString, pointAt, positionNow, pruneShapes, shapesToLoad, type PlannedTrip, type ShapeCache, type TripRow } from '../../tools/demo-drive.ts';

// About 915 m east at Kobe's latitude, and back (a loop).
const path = buildPath(parseLineString('LINESTRING(135.2 34.7, 135.21 34.7, 135.2 34.7)'));
const stops = [
  { arrival: 0, departure: 0, dist: 0 },
  { arrival: 300, departure: 360, dist: path.cum[1] ?? 0 },
  { arrival: 660, departure: 660, dist: path.cum[2] ?? 0 },
];

describe('demo drive', () => {
  it('measures the path along its vertices', () => {
    assert.ok(Math.abs((path.cum[1] ?? 0) - 915) < 5, `leg ${path.cum[1]}`);
    assert.ok(Math.abs((path.cum[2] ?? 0) - 2 * (path.cum[1] ?? 0)) < 0.01);
  });

  it('waits at the first stop, drives evenly, stands at a stop, ends at the last', () => {
    assert.equal(distAt(stops, -60), 0);
    assert.ok(Math.abs(distAt(stops, 150) - (path.cum[1] ?? 0) / 2) < 0.01);
    assert.equal(distAt(stops, 330), path.cum[1]);
    assert.equal(distAt(stops, 9999), path.cum[2]);
  });

  it('places the bus on the way back of a loop, heading west', () => {
    const p = pointAt(path, (path.cum[1] ?? 0) * 1.5);
    assert.ok(Math.abs(p.lon - 135.205) < 1e-6 && Math.abs(p.lat - 34.7) < 1e-9);
    assert.ok(Math.abs(p.bearing - 270) < 1, `bearing ${p.bearing}`);
  });

  it('is late by the same 0–3 minutes for a trip every time', () => {
    const a = lateSeconds('d1000000-0000-4000-8000-000000000001');
    assert.equal(a, lateSeconds('d1000000-0000-4000-8000-000000000001'));
    assert.ok(a >= 0 && a <= 180);
  });

  it('drives the trip whose window is open, else waits for the next one', () => {
    const trip = (id: string, start: number): PlannedTrip => ({ instanceId: id, deviceId: 'd', vehicleName: 'Bus', start, stops, path });
    const trips = [trip('a', 10_000), trip('b', 20_000)];
    const driving = positionNow(trips, 10_150);
    assert.equal(driving?.trip.instanceId, 'a');
    assert.equal(driving.moving, true);
    const idle = positionNow(trips, 15_000);
    assert.equal(idle?.trip.instanceId, 'b');
    assert.equal(idle.moving, false);
    assert.equal(positionNow(trips, 30_000), null);
  });

  describe('shape cache (server#247)', () => {
    const row = (id: string, shape: string, version = 'v1', pattern = 'p1', start = '1000'): TripRow => ({
      instance_id: id, device_id: 'dev', vehicle_name: 'Bus', start_epoch: start, pattern_id: pattern, shape_id: shape, shape_version: version,
    });

    it('reads each shape once, however many trips use it', () => {
      const shapes: ShapeCache = new Map();
      const rows = [row('a', 's1'), row('b', 's1'), row('c', 's2')];
      assert.deepEqual(shapesToLoad(rows, shapes), ['s1', 's2']);
      shapes.set('s1', { version: 'v1', path });
      shapes.set('s2', { version: 'v1', path });
      assert.deepEqual(shapesToLoad(rows, shapes), []);
    });

    it('reads a shape again when it changed', () => {
      const shapes: ShapeCache = new Map([['s1', { version: 'v1', path }]]);
      assert.deepEqual(shapesToLoad([row('a', 's1', 'v2')], shapes), ['s1']);
    });

    it('forgets shapes no trip uses any more', () => {
      const shapes: ShapeCache = new Map([['s1', { version: 'v1', path }], ['old', { version: 'v1', path }]]);
      pruneShapes([row('a', 's1')], shapes);
      assert.deepEqual([...shapes.keys()], ['s1']);
    });

    it('builds the trips from rows, pattern stops and cached shapes, skipping what cannot be driven', () => {
      const shapes: ShapeCache = new Map([['s1', { version: 'v1', path }], ['bad', { version: 'v1', path: null }]]);
      const raw = stops.map((s) => ({ arrival: s.arrival, departure: s.departure, dist: s.dist }));
      const stopsByPattern = new Map([['p1', raw], ['nodist', [...raw.slice(1), { arrival: 1, departure: 1, dist: null }]]]);
      const plan = buildPlan([
        row('ok2', 's1', 'v1', 'p1', '5000'), row('ok1', 's1'), row('badshape', 'bad'), row('noshape', 'missing'), row('nostops', 's1', 'v1', 'none'), row('nodist', 's1', 'v1', 'nodist'),
      ], stopsByPattern, shapes);
      assert.deepEqual(plan.trips.map((t) => t.instanceId), ['ok1', 'ok2']);
      assert.ok(plan.trips.every((t) => t.path === path));
      const starts = plan.trips.map((t) => t.start);
      assert.deepEqual(starts, [...starts].sort((x, y) => x - y));
      assert.deepEqual([...plan.devices], [['dev', 'Bus']]);
    });
  });
});
