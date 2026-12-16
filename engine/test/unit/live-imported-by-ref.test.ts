/**
 * An imported feed without Postgres rows (server#175) in the live
 * directory: its routes, stops, trips and short codes are answered by ref,
 * its patterns by file key (`<feed key>#pattern:<key>`), and a feed that
 * still has rows keeps its Postgres ids.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { Hono } from 'hono';
import { systemClock } from '../../src/core/engine.ts';
import { registerLiveRoutes } from '../../src/http/live.ts';
import { Directory } from '../../src/live/directory.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { defaultStreamLimits, StreamRegistry } from '../../src/live/streams.ts';
import type { RouteView, StopView } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { ImportedLookup } from '../../src/timetables/directory.ts';
import type { FeedSpec, PgExtras } from '../timetable-file.ts';
import { writeMergedFeeds } from '../timetable-file.ts';
import { SseReader, TokenSigner } from '../replay/live.ts';

const NOW = new Date('2027-01-05T01:00:00Z');
const OP = 'op-ref';
const KEY = '9000020282031-r';
const root = mkdtempSync(join(tmpdir(), 'live-by-ref-'));
const feed: FeedSpec = {
  key: KEY, operatorId: OP, withoutRows: true,
  stops: [
    { gtfsId: 'S1', pgId: 'unused-1', name: { ja: '駅前' }, lat: 34.7, lon: 135.2 },
    { gtfsId: 'S 2', pgId: 'unused-2', name: { ja: '病院前' }, lat: 34.71, lon: 135.21 },
  ],
  route: { gtfsId: 'R1', pgId: 'unused-r', name: { ja: '本線' }, shortName: '1' },
  calendar: { gtfsId: 'wd', pgId: 'unused-c', weekdays: 31, startDate: '2027-01-01', endDate: '2027-12-31' },
  pattern: { key: 'p', pgId: 'unused-p', direction: 1, stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }, { seq: 2, stop: 'S 2', arrival: 600, departure: 600 }] },
  trips: [{ gtfsId: 'T1', pgId: 'unused-t', startTime: 28_800 }],
  shape: { gtfsId: 'SH1', pgId: 'unused-s', points: [[135.2, 34.7], [135.21, 34.71]] },
};
const S2 = `${KEY}:S%202`;

function extras(defaultVisibility: 'public' | 'invited_eta' = 'public'): PgExtras {
  return {
    operators: new Map([[OP, { slug: 'refbus', name: { ja: '参照バス' }, defaultVisibility }]]),
    routes: new Map(),
    slugHistory: [],
    codes: [
      { code: 'k7q2ref', kind: 'stop', operatorId: OP, targetId: null, revoked: false, feedKey: KEY, ref: S2, gone: false },
      { code: 'r1rref1', kind: 'route', operatorId: OP, targetId: null, revoked: false, feedKey: KEY, ref: `${KEY}:R1`, gone: false },
      { code: 'goneref', kind: 'stop', operatorId: OP, targetId: null, revoked: false, feedKey: KEY, ref: `${KEY}:S1`, gone: true },
    ],
  };
}

const files: DatabaseSync[] = [];
function open(x: PgExtras = extras(), feeds: FeedSpec[] = [feed]): ImportedLookup {
  const path = join(root, `file-${String(files.length)}.sqlite`);
  writeMergedFeeds(path, feeds, x);
  const db = new DatabaseSync(path, { readOnly: true });
  files.push(db);
  return new ImportedLookup(() => db);
}
after(() => { for (const db of files) db.close(); rmSync(root, { recursive: true, force: true }); });
const lookup = open();

function snapshot(): LiveSnapshot {
  return {
    loadedAt: NOW,
    operators: [], routes: [], stops: [], patterns: [], patternStops: [], trips: [], instances: [],
    staffRoles: [], driverVehicles: [], memberships: [], audienceRoutes: [], tripAudiences: [], subscriptions: [], followedStops: [],
    routeSlugHistory: [], stopSlugHistory: [], operatorSlugHistory: [], printSheets: [], publicCodes: [], catalogVersions: [],
    importedOperatorIds: [OP],
  };
}

describe('an imported feed without Postgres rows in the live directory (server#175)', () => {
  it('has its routes by ref, shown by the operator\'s default', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.deepEqual(dir.routes.get(`${KEY}:R1`), {
      id: `${KEY}:R1`, operatorId: OP, slug: `${KEY}:R1`, name: { ja: '本線' }, shortName: '1', color: null, textColor: null,
      visibility: null, active: true, ref: `${KEY}:R1`,
    });
    assert.equal(dir.publicOperator('refbus')?.id, OP);
    assert.equal(dir.routeBySlug('refbus', `${KEY}:R1`)?.row.id, `${KEY}:R1`, 'its slug is its ref');
  });

  it('finds stops, trips, patterns and routes of stops by ref and file key', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.deepEqual(dir.stop(S2), { id: S2, operatorId: OP, slug: '', name: { ja: '病院前' }, lon: 135.21, lat: 34.71, ref: S2 });
    assert.deepEqual(dir.trip(`${KEY}:T1`), { id: `${KEY}:T1`, patternId: `${KEY}#pattern:p`, startTimeS: 28_800, headsign: null, vehicleId: null });
    assert.equal(dir.routeOfPattern(`${KEY}#pattern:p`), `${KEY}:R1`);
    assert.equal(dir.stop(`${KEY}:S9`), undefined);
    assert.equal(dir.stop(`${KEY}:S%20%32`), undefined, 'not a ref that is not canonical');
    assert.equal(dir.stop('9000020282031-other:S1'), undefined, 'not another feed');
    assert.equal(dir.trip(`${KEY}:R1`), undefined);
    assert.equal(dir.idOfRef('stop', S2), S2);
    assert.equal(dir.idOfRef('route', `${KEY}:R1`), `${KEY}:R1`);
    assert.equal(dir.idOfRef('route', S2), undefined, 'not a ref of another kind');
  });

  it('resolves short codes to refs; a gone one names the operator only', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.equal(dir.byCode('stop', 'k7q2ref')?.id, S2);
    assert.equal(dir.byCode('route', 'r1rref1')?.id, `${KEY}:R1`);
    assert.equal(dir.byCode('stop', 'goneref'), undefined);
    assert.equal(dir.codeOperator('goneref')?.id, OP);
  });

  it('access and shapes by ref, not while the operator is not public', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.equal(dir.access.stopAccess(null, S2, NOW), 2);
    assert.equal(dir.access.patternAccess(null, `${KEY}#pattern:p`), 2);
    assert.deepEqual(dir.routeShapes(`${KEY}:R1`), [{ ref: `${KEY}:SH1`, directions: [1], coordinates: [[135.2, 34.7], [135.21, 34.71]] }]);
    const invited = new Directory(snapshot(), open(extras('invited_eta')));
    assert.equal(invited.access.stopAccess(null, S2, NOW), 0);
    assert.equal(invited.publicOperator('refbus'), undefined);
  });

  it('one operator with a feed without rows and a feed with rows: each by its own ids, codes too', () => {
    const rows: FeedSpec = {
      ...feed, key: `${KEY}-b`, withoutRows: false,
      stops: [{ gtfsId: 'S1', pgId: 'stop-b1', slug: 'minato', name: { ja: '港' }, lat: 34.72, lon: 135.22 }],
      route: { ...feed.route, pgId: 'route-b' },
      pattern: { key: 'p', pgId: 'pattern-b', stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }] },
      trips: [{ gtfsId: 'T1', pgId: 'trip-b', startTime: 30_000 }],
      shape: undefined,
    };
    const x = extras();
    const mixed = open({
      ...x,
      routes: new Map([['route-b', { slug: 'minato-sen', visibility: null, active: true, sortOrder: 0 }]]),
      // By Postgres id and without a feed key: filed under the operator's first feed (the one without rows).
      codes: [...x.codes, { code: 'minatob', kind: 'stop', operatorId: OP, targetId: 'stop-b1', revoked: false }],
    }, [feed, rows]);
    const dir = new Directory(snapshot(), mixed);
    assert.equal(dir.routes.get(`${KEY}:R1`)?.id, `${KEY}:R1`);
    assert.equal(dir.routes.get('route-b')?.ref, `${KEY}-b:R1`);
    assert.equal(dir.byCode('stop', 'minatob')?.id, 'stop-b1', 'the target\'s own feed decides, not the feed the code is filed under');
    assert.equal(dir.byCode('stop', 'k7q2ref')?.id, S2);
  });

  it('a feed with rows next to it keeps its Postgres ids', () => {
    const rows: FeedSpec = {
      ...feed, key: `${KEY}-b`, operatorId: 'op-rows', withoutRows: false,
      stops: [{ gtfsId: 'S1', pgId: 'stop-b1', slug: 'minato', name: { ja: '港' }, lat: 34.72, lon: 135.22 }],
      route: { ...feed.route, pgId: 'route-b' },
      pattern: { key: 'p', pgId: 'pattern-b', stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }] },
      trips: [{ gtfsId: 'T1', pgId: 'trip-b', startTime: 30_000 }],
      shape: undefined,
    };
    const x = extras();
    const both = open({
      ...x,
      operators: new Map([...x.operators, ['op-rows', { slug: 'rows', name: { ja: '行バス' }, defaultVisibility: 'public' }]]),
      routes: new Map([['route-b', { slug: 'minato-sen', visibility: null, active: true, sortOrder: 0 }]]),
    }, [feed, rows]);
    const dir = new Directory({ ...snapshot(), importedOperatorIds: [OP, 'op-rows'] }, both);
    assert.equal(dir.routes.get('route-b')?.ref, `${KEY}-b:R1`);
    assert.equal(dir.routes.get(`${KEY}-b:R1`), undefined);
    assert.equal(dir.idOfRef('stop', `${KEY}-b:S1`), 'stop-b1');
    assert.equal(dir.stop(`${KEY}-b:S1`), undefined, 'a feed with rows: by Postgres id only');
    assert.equal(dir.trip('trip-b')?.patternId, 'pattern-b');
    assert.equal(dir.stop(S2)?.id, S2);
  });
});

describe('a feed without rows over HTTP (server#175)', () => {
  const RIDER = '0f000000-0000-4000-8000-00000000000a';
  const signer = new TokenSigner();

  it('a route and a stop by ref, and the route\'s shapes', async () => {
    const hub = new LiveHub({
      store: { loadLiveSnapshot: () => Promise.resolve(snapshot()), loadLiveInstances: () => Promise.resolve([]), listenLiveChanges: () => Promise.resolve(() => Promise.resolve()) },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, imported: lookup,
    });
    await hub.reload();
    const a = new Hono();
    registerLiveRoutes(a, { hub, verifier: signer.verifier(), streams: new StreamRegistry(defaultStreamLimits), log: silentLogger });
    const get = (path: string): Promise<Response> =>
      Promise.resolve(a.request(path, { headers: { Authorization: `Bearer ${signer.token(RIDER)}` } }));
    const seg = encodeURIComponent;
    const route = await get(`/v1/live/routes/${seg(`${KEY}:R1`)}`);
    assert.equal(route.status, 200);
    assert.equal(((await route.json()) as RouteView).route.id, `${KEY}:R1`);
    const stop = await get(`/v1/live/stops/${seg(S2)}`);
    assert.equal(stop.status, 200);
    assert.deepEqual([((await stop.json()) as StopView).stop.id], [S2]);
    const shapes = await get(`/v1/public/shapes/routes/${seg(`${KEY}:R1`)}`);
    assert.equal(shapes.status, 200);
    assert.equal(((await shapes.json()) as { routeId: string }).routeId, `${KEY}:R1`);
  });
  it('the topic stream: a route by a ref with an encoded GTFS id, and the same route by uuid and by ref as two topics', async () => {
    const ROUTE_UUID = '00000000-0000-4000-8000-0000000000b1';
    const withRows: FeedSpec = {
      ...feed, key: `${KEY}-b`, operatorId: 'op-rows', withoutRows: false,
      stops: [{ gtfsId: 'S1', pgId: 'stop-b1', slug: 'minato', name: { ja: '港' }, lat: 34.72, lon: 135.22 }],
      route: { ...feed.route, gtfsId: 'R 1', pgId: ROUTE_UUID },
      pattern: { key: 'p', pgId: 'pattern-b', stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }] },
      trips: [{ gtfsId: 'T1', pgId: 'trip-b', startTime: 30_000 }],
      shape: undefined,
    };
    const x = extras();
    const both = open({
      ...x,
      operators: new Map([...x.operators, ['op-rows', { slug: 'rows', name: { ja: '行バス' }, defaultVisibility: 'public' }]]),
      routes: new Map([[ROUTE_UUID, { slug: 'minato-sen', visibility: null, active: true, sortOrder: 0 }]]),
    }, [feed, withRows]);
    const hub = new LiveHub({
      store: {
        loadLiveSnapshot: () => Promise.resolve({ ...snapshot(), importedOperatorIds: [OP, 'op-rows'] }),
        loadLiveInstances: () => Promise.resolve([]), listenLiveChanges: () => Promise.resolve(() => Promise.resolve()),
      },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, imported: both,
    });
    await hub.reload();
    const a = new Hono();
    registerLiveRoutes(a, { hub, verifier: signer.verifier(), streams: new StreamRegistry(defaultStreamLimits), log: silentLogger });
    const ref = `${KEY}-b:R%201`;
    const res = await a.request(`/v1/live/stream?topics=${encodeURIComponent(`route:${ref},route:${ROUTE_UUID},route:${KEY}:R1`)}`,
      { headers: { Authorization: `Bearer ${signer.token(RIDER)}` } });
    assert.equal(res.status, 200);
    const r = new SseReader(res);
    await r.until(() => r.events('route').length === 3);
    const routes = r.events('route') as (RouteView & { topic: string })[];
    assert.deepEqual(routes.map((e) => [e.topic, e.route.id]).sort(), [
      [`route:${KEY}:R1`, `${KEY}:R1`], [`route:${ref}`, ROUTE_UUID], [`route:${ROUTE_UUID}`, ROUTE_UUID],
    ].sort(), 'a route named twice is two topics with the same events: name each route once');
    await r.cancel();
  });
});
