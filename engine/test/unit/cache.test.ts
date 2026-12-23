import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildCache, progressFromRow } from '../../src/core/cache.ts';
import { LocalPlane, Polyline, type XY } from '../../src/geo/plane.ts';
import type { SnapshotRows } from '../../src/store/store.ts';

const plane = new LocalPlane({ lon: 135.19, lat: 34.69 });

function rows(shape: XY[], stops: { at: XY; offset: number }[]): SnapshotRows {
  const ll = (p: XY): [number, number] => {
    const q = plane.toLonLat(p);
    return [q.lon, q.lat];
  };
  return {
    operators: [{ id: 'o', timezone: 'Asia/Tokyo', shiftEndMarginS: 1800, shiftIdleEndS: 7200 }],
    vehicles: [],
    shifts: [],
    shapes: [{ id: 's', operatorId: 'o', coordinates: shape.map(ll), lengthM: new Polyline(shape).length }],
    patterns: [{ id: 'p', operatorId: 'o', routeId: 'r', shapeId: 's' }],
    patternStops: stops.map((s, i) => {
      const [lon, lat] = ll(s.at);
      return { patternId: 'p', sequence: i + 1, lon, lat, distAlongShape: null, arrivalOffsetS: s.offset, departureOffsetS: s.offset };
    }),
    instances: [],
  };
}

const dists = (r: SnapshotRows): number[] => buildCache(r).patterns.get('p')?.stops.map((s) => Math.round(s.distM)) ?? [];

describe('stop projection without dist_along_shape', () => {
  // A 12 m wide two-way street: out along y = 0, back along y = 12.
  const street = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 12 }, { x: 0, y: 12 }];

  it('a stop on the return side, scheduled on the way back, lands on the return pass', () => {
    const r = rows(street, [{ at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 400, y: 14 }, offset: 450 }, { at: { x: 0, y: 12 }, offset: 600 }]);
    const d = dists(r);
    assert.ok(Math.abs((d[1] ?? 0) - 1612) < 3, String(d));
  });

  it('a stop scheduled on the way out lands on the outbound pass', () => {
    const r = rows(street, [{ at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 400, y: 7 }, offset: 120 }, { at: { x: 0, y: 12 }, offset: 600 }]);
    assert.ok(Math.abs((dists(r)[1] ?? 0) - 400) < 3, String(dists(r)));
  });

  it('a loop serving a stop twice: each visit on its own pass', () => {
    const loop = [{ x: 0, y: 0 }, { x: 500, y: 0 }, { x: 500, y: 500 }, { x: 0, y: 500 }, { x: 0, y: 0 }, { x: -300, y: 0 }];
    const r = rows(loop, [
      { at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 500, y: 250 }, offset: 200 }, { at: { x: 0, y: 0 }, offset: 600 }, { at: { x: -300, y: 0 }, offset: 700 },
    ]);
    assert.deepEqual(dists(r), [0, 750, 2000, 2300]);
    assert.equal(buildCache(r).stopsWithoutDist, 4);
  });
});

describe('live trips in the cache', () => {
  const live = (id: string, planned: { lon: number; lat: number; arr: Date | null; dep: Date | null }[]): SnapshotRows['instances'][number] => ({
    id, operatorId: 'o', serviceDate: '2026-11-24', kind: 'live', tripId: null, patternId: null, routeId: null, startTimeS: null,
    vehicleId: 'v', defaultVehicleId: null, status: 'planned', startedBy: 'driver', progressM: 0, progressAt: null,
    lastConfirmedStopSequence: null, offRouteSince: null, startedAt: null, endedAt: null, run: 0, stopEvents: [], title: { en: 'Tour' },
    visibleUntil: null, createdAt: new Date('2026-11-23T20:00:00Z'), notBefore: null, plannedStart: null,
    plannedStops: planned.map((p, i) => ({ sequence: i + 1, lon: p.lon, lat: p.lat, plannedArrival: p.arr, plannedDeparture: p.dep })),
  });

  it('planned stops far away do not move the plane of an operator with shapes (its scheduled trips match as before)', () => {
    const r = rows([{ x: 0, y: 0 }, { x: 1000, y: 0 }], [{ at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 1000, y: 0 }, offset: 120 }]);
    const before = buildCache(r).operators.get('o')?.plane.toXY({ lon: 135.2, lat: 34.7 });
    r.instances.push(live('L', [{ lon: 139.7, lat: 35.7, arr: null, dep: null }, { lon: 139.8, lat: 35.7, arr: null, dep: null }]));
    const after = buildCache(r).operators.get('o')?.plane.toXY({ lon: 135.2, lat: 34.7 });
    assert.deepEqual(after, before);
  });

  it('window anchors: the first stop\'s time opens it, the last stop\'s closes it; otherwise the day', () => {
    const r = rows([{ x: 0, y: 0 }, { x: 1000, y: 0 }], [{ at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 1000, y: 0 }, offset: 120 }]);
    const nine = new Date('2026-11-24T00:00:00Z');
    const two = new Date('2026-11-24T05:00:00Z');
    r.instances.push(
      live('first-only', [{ lon: 135.19, lat: 34.69, arr: null, dep: nine }, { lon: 135.2, lat: 34.69, arr: null, dep: null }]),
      live('last-only', [{ lon: 135.19, lat: 34.69, arr: null, dep: null }, { lon: 135.2, lat: 34.69, arr: two, dep: null }]),
      live('middle-only', [{ lon: 135.19, lat: 34.69, arr: null, dep: null }, { lon: 135.2, lat: 34.69, arr: nine, dep: null }, { lon: 135.21, lat: 34.69, arr: null, dep: null }]),
    );
    const c = buildCache(r).instances;
    const a = c.get('first-only')?.instance;
    assert.equal(a?.timedStart, true);
    assert.equal(a.timedEnd, false);
    assert.equal(a.startAt.toISOString(), nine.toISOString());
    assert.equal(a.endAt.toISOString(), '2026-11-24T15:00:00.000Z', 'end of the service day (Tokyo)');
    const b = c.get('last-only')?.instance;
    assert.equal(b?.timedStart, false);
    assert.equal(b.startAt.toISOString(), '2026-11-23T20:00:00.000Z', 'when it was saved');
    assert.equal(b.endAt.toISOString(), two.toISOString());
    const m = c.get('middle-only')?.instance;
    assert.equal(m?.timedStart, false);
    assert.equal(m.timedEnd, false);
  });

  it('an earliest start (not_before) moves the start of a trip without a first planned time, never earlier (server#121)', () => {
    const r = rows([{ x: 0, y: 0 }, { x: 1000, y: 0 }], [{ at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 1000, y: 0 }, offset: 120 }]);
    const noon = new Date('2026-11-24T03:00:00Z');
    const early = new Date('2026-11-23T10:00:00Z');
    const stops = [{ lon: 135.19, lat: 34.69, arr: null, dep: null }, { lon: 135.2, lat: 34.69, arr: null, dep: null }];
    r.instances.push({ ...live('noon', stops), notBefore: noon }, { ...live('early', stops), notBefore: early });
    const c = buildCache(r).instances;
    const n = c.get('noon')?.instance;
    assert.equal(n?.startAt.toISOString(), noon.toISOString());
    assert.equal(n.notBefore?.toISOString(), noon.toISOString());
    assert.equal(c.get('early')?.instance.startAt.toISOString(), '2026-11-23T20:00:00.000Z', 'when it was saved, the later one');
  });

  it('a live trip on a pattern: timed by its planned start and the pattern, without one from when it was saved (server#355)', () => {
    const r = rows([{ x: 0, y: 0 }, { x: 1000, y: 0 }], [{ at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 1000, y: 0 }, offset: 120 }]);
    const start = new Date('2026-11-23T22:30:00Z');
    r.instances.push({ ...live('planned', []), patternId: 'p', plannedStart: start }, { ...live('open', []), patternId: 'p' });
    const c = buildCache(r).instances;
    const p = c.get('planned')?.instance;
    assert.ok(p);
    assert.deepEqual([p.timedStart, p.timedEnd, p.startAt, p.endAt], [true, true, start, new Date(start.getTime() + 120_000)]);
    const o = c.get('open')?.instance;
    assert.deepEqual([o?.timedStart, o?.timedEnd, o?.startAt.toISOString()], [false, false, '2026-11-23T20:00:00.000Z']);
  });
});

describe('trips that have not started share their progress (server#323)', () => {
  const scheduled = (id: string, over: Partial<SnapshotRows['instances'][number]> = {}): SnapshotRows['instances'][number] => ({
    id, operatorId: 'o', serviceDate: '2026-11-24', kind: 'scheduled', tripId: `t-${id}`, patternId: 'p', routeId: 'r', startTimeS: 8 * 3600,
    vehicleId: null, defaultVehicleId: 'v', status: 'planned', startedBy: 'schedule', progressM: 0, progressAt: null,
    lastConfirmedStopSequence: null, offRouteSince: null, startedAt: null, endedAt: null, run: 0, stopEvents: [], title: null,
    visibleUntil: null, createdAt: new Date('2026-11-23T20:00:00Z'), notBefore: null, plannedStart: null, plannedStops: [], ...over,
  });
  const built = (...instances: SnapshotRows['instances']): Map<string, ReturnType<typeof progressFromRow>> => {
    const r = rows([{ x: 0, y: 0 }, { x: 1000, y: 0 }], [{ at: { x: 0, y: 0 }, offset: 0 }, { at: { x: 500, y: 0 }, offset: 60 }, { at: { x: 1000, y: 0 }, offset: 120 }]);
    r.instances.push(...instances);
    return new Map([...buildCache(r).instances.values()].map(({ row, instance }) => [row.id, progressFromRow(row, instance)]));
  };

  it('two untouched trips on one pattern: one frozen progress, with blank stops', () => {
    const p = built(scheduled('a'), scheduled('b'));
    assert.equal(p.get('a'), p.get('b'));
    assert.ok(Object.isFrozen(p.get('a')));
    assert.ok(Object.isFrozen(p.get('a')?.stops));
    assert.deepEqual(p.get('a')?.stops.map((s) => [s.sequence, s.state]), [[1, 'upcoming'], [2, 'upcoming'], [3, 'upcoming']]);
    assert.equal(p.get('a')?.status, 'planned');
  });

  it('a trip with a vehicle set has its own progress, sharing only the blank stops', () => {
    const p = built(scheduled('a'), scheduled('b', { vehicleId: 'v2' }));
    assert.notEqual(p.get('a'), p.get('b'));
    assert.equal(p.get('b')?.vehicleId, 'v2');
    assert.equal(p.get('a')?.stops, p.get('b')?.stops);
  });

  it('a trip with stop events or a run has its own progress and stops', () => {
    const at = new Date('2026-11-23T23:01:00Z');
    const p = built(scheduled('a'), scheduled('b', { stopEvents: [{ sequence: 1, state: 'arrived', eta: null, arrivedAt: at, departedAt: null, passedAt: null }] }), scheduled('c', { run: 1 }));
    assert.notEqual(p.get('b')?.stops, p.get('a')?.stops);
    assert.equal(p.get('b')?.stops[0]?.state, 'arrived');
    assert.notEqual(p.get('c'), p.get('a'));
    assert.equal(p.get('c')?.run, 1);
    assert.ok(!Object.isFrozen(p.get('c')));
  });

  it('a trip started by a driver is not shared', () => {
    const p = built(scheduled('a'), scheduled('b', { startedBy: 'driver' }));
    assert.notEqual(p.get('a'), p.get('b'));
    assert.equal(p.get('b')?.startedBy, 'driver');
  });
});
