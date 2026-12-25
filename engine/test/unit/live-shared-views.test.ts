/** Route and trip views shared between SSE streams (server#250). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Change } from '../../src/live/hub.ts';
import { digestOf, SharedViews } from '../../src/live/shared-views.ts';
import { ContentDiffer } from '../../src/live/streams.ts';
import type { ViewContext } from '../../src/live/views.ts';

function setup(maxAgeMs = 1000) {
  let listener: ((c: Change) => void) | null = null;
  const shared = new SharedViews((l) => { listener = l; return () => { listener = null; }; }, maxAgeMs);
  const dir = { access: { viewKey: (uid: string | null) => (uid === 'staff' ? 'uid:staff' : 'plain:[]') } };
  let t = 1_000_000;
  const ctx = (d: object = dir): ViewContext => ({ dir: d, now: new Date(t) }) as unknown as ViewContext;
  let builds = 0;
  const get = (kind: 'route' | 'trip', id: string, uid: string, d?: object) =>
    shared.get(kind, id, ctx(d), { uid }, () => { builds++; return { id, n: builds }; });
  return {
    shared, get, builds: () => builds,
    tick: (ms: number) => { t += ms; },
    change: (c: Change) => { listener?.(c); },
  };
}

describe('shared stream views (server#250)', () => {
  it('builds once for viewers with the same key, apart for others', () => {
    const s = setup();
    const a = s.get('route', 'r1', 'rider-a');
    const b = s.get('route', 'r1', 'rider-b');
    assert.equal(a, b);
    assert.equal(s.builds(), 1);
    s.get('route', 'r1', 'staff');
    s.get('route', 'r2', 'rider-a');
    s.get('trip', 'r1', 'rider-a');
    assert.equal(s.builds(), 4);
    assert.deepEqual(s.shared.metrics, { builds: 4, hits: 1 });
  });

  it('route views by the route key, trip views by the trip key; parts apart, dropped together (server#311)', () => {
    const on: { change?: (c: Change) => void } = {};
    const shared = new SharedViews((l) => { on.change = l; return () => { delete on.change; }; });
    // A follower and a non-follower with the same audiences: one route key, two trip keys.
    const viewKey = (uid: string | null, _now: Date, kind: 'route' | 'trip'): string =>
      (kind === 'route' ? 'member:["a"]' : uid === 'follower' ? 'member:["a"]:[]:["s1"]' : 'member:["a"]:[]:[]');
    const ctx = { dir: { access: { viewKey } }, now: new Date(1_000_000) } as unknown as ViewContext;
    const count = { builds: 0 };
    const get = (kind: 'route' | 'trip', uid: string, variant = '') =>
      shared.get(kind, 'x', ctx, { uid }, () => ({ n: ++count.builds }), variant);
    const builds = (): number => count.builds;
    assert.equal(get('route', 'follower'), get('route', 'member'));
    assert.equal(builds(), 1, 'one route build for both');
    assert.notEqual(get('trip', 'follower'), get('trip', 'member'));
    assert.equal(builds(), 3, 'trip views apart');
    const all = get('route', 'member', 'all');
    const live = get('route', 'member', 'live');
    assert.notEqual(all, live, 'parts never share an entry');
    assert.equal(get('route', 'follower', 'live'), live);
    on.change?.({ all: false, routeIds: ['x'], tripIds: [] });
    const n = builds();
    get('route', 'member', 'all');
    get('route', 'member', 'live');
    assert.equal(builds(), n + 2, 'a change of the route drops every part');
  });

  it('builds again after a change of the route, the trip or everything, not after others', () => {
    const s = setup();
    s.get('route', 'r1', 'x');
    s.get('trip', 't1', 'x');
    s.change({ all: false, routeIds: ['r2'], tripIds: ['t2'] });
    s.get('route', 'r1', 'x');
    s.get('trip', 't1', 'x');
    assert.equal(s.builds(), 2, 'other routes and trips keep the views');
    s.change({ all: false, routeIds: ['r1'], tripIds: [] });
    s.get('route', 'r1', 'x');
    s.get('trip', 't1', 'x');
    assert.equal(s.builds(), 3);
    s.change({ all: false, routeIds: [], tripIds: ['t1'] });
    s.get('trip', 't1', 'x');
    assert.equal(s.builds(), 4);
    s.change({ all: true });
    s.get('route', 'r1', 'x');
    s.get('trip', 't1', 'x');
    assert.equal(s.builds(), 6);
  });

  it('uses a view for at most maxAgeMs, and only with its directory; old entries are swept', () => {
    const s = setup(1000);
    s.get('route', 'r1', 'x');
    s.tick(999);
    s.get('route', 'r1', 'x');
    assert.equal(s.builds(), 1);
    s.tick(1);
    s.get('route', 'r1', 'x');
    assert.equal(s.builds(), 2);
    s.get('route', 'r1', 'x', { access: { viewKey: () => 'plain:[]' } });
    assert.equal(s.builds(), 3, 'another directory');
    s.get('route', 'r9', 'x');
    s.tick(5000);
    s.get('route', 'r1', 'x');
    assert.equal(s.shared.size, 1, 'only the fresh entry is left');
  });

  it('keeps null (not visible) too, and computes the digest once', () => {
    const s = setup();
    let n = 0;
    const ctx = { dir: { access: { viewKey: () => 'plain:[]' } }, now: new Date(0) } as unknown as ViewContext;
    assert.equal(s.shared.get('trip', 'gone', ctx, { uid: 'a' }, () => { n++; return null; }), null);
    assert.equal(s.shared.get('trip', 'gone', ctx, { uid: 'b' }, () => { n++; return null; }), null);
    assert.equal(n, 1);
    const v = s.get('route', 'r1', 'a');
    assert.ok(v);
    assert.equal(v.digest(), v.digest());
  });

  it('a differ with the shared digest sends exactly what it sends without', () => {
    const view = (at: string, access: string, trips: object[]) => ({ v: 1, generatedAt: at, route: { id: 'r' }, access, trips });
    const trip = (id: string, eta: string) => ({ id, stops: [{ sequence: 1, eta }] });
    const seq = [
      view('t0', 'map', [trip('a', '10:00'), trip('b', '11:00')]),
      view('t1', 'map', [trip('a', '10:00'), trip('b', '11:00')]),
      view('t2', 'map', [trip('a', '10:00'), trip('b', '11:02')]),
      view('t3', 'map', [trip('b', '11:02'), trip('c', '12:00')]),
      view('t4', 'eta', [trip('b', '11:02'), trip('c', '12:00')]),
    ];
    for (const tripsOnly of [true, false]) {
      const plain = new ContentDiffer(tripsOnly);
      const shared = new ContentDiffer(tripsOnly);
      for (const v of seq) assert.deepEqual(shared.next(v, digestOf(v)), plain.next(v));
    }
  });

  it('a publisher\'s notices come with the whole view, and not again with every bus that moves', () => {
    const view = (eta: string, notices?: object[]) => ({ v: 1, generatedAt: eta, trips: [{ id: 'a', eta }, { id: 'b' }], ...(notices ? { notices } : {}) });
    const d = new ContentDiffer(true);
    const n = [{ id: 'n1' }];
    assert.deepEqual(d.next(view('1', n)), view('1', n));
    assert.deepEqual(d.next(view('2', n)), { v: 1, generatedAt: '2', partial: true, trips: [{ id: 'a', eta: '2' }] });
    assert.deepEqual(d.next(view('2')), view('2'), 'taken back: the whole view, without');
  });
});
