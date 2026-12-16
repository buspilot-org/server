/**
 * Imported operators in the live API come from the timetable file
 * (server#173): their operators and routes (added to the directory), stops,
 * patterns, trips, short codes and earlier slugs. The directory and the
 * access rules answer from the file for imported operators, and never for an
 * operator claimed since the file was built (an Office operator in the
 * snapshot).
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
import type { LiveOperatorRow, LiveSnapshot } from '../../src/live/types.ts';
import { ImportedLookup } from '../../src/timetables/directory.ts';
import type { FeedSpec, PgExtras } from '../timetable-file.ts';
import { writeMergedFeeds, writeMergedTimetableFile } from '../timetable-file.ts';
import { TokenSigner } from '../replay/live.ts';

const NOW = new Date('2027-01-05T01:00:00Z');
const OP = 'op-imp';
const KEY = '9000020282031-t';
const root = mkdtempSync(join(tmpdir(), 'live-imported-'));
const feed: FeedSpec = {
  key: KEY, operatorId: OP,
  stops: [
    { gtfsId: 'S1', pgId: 'stop-1', slug: 'ekimae', name: { ja: '駅前' }, lat: 34.7, lon: 135.2 },
    { gtfsId: 'S2', pgId: 'stop-2', slug: 'byoin', name: { ja: '病院前' }, lat: 34.71, lon: 135.21 },
  ],
  route: { gtfsId: 'R1', pgId: 'route-1', name: { ja: '本線' }, shortName: '1' },
  calendar: { gtfsId: 'wd', pgId: 'cal-1', weekdays: 31, startDate: '2027-01-01', endDate: '2027-12-31' },
  pattern: { key: 'p', pgId: 'pattern-1', direction: 1, stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }, { seq: 2, stop: 'S2', arrival: 600, departure: 600 }] },
  trips: [{ gtfsId: 'T1', pgId: 'trip-1', startTime: 28_800 }],
  shape: { gtfsId: 'SH 1', pgId: 'shape-1', points: [[135.2, 34.7], [135.205, 34.705], [135.21, 34.71]] },
};
const attribution = {
  publisher_name: '神河町', publisher_url: null, feed_name: 'bus', feed_page_url: null, licence_id: 'CC BY 4.0', licence_url: null,
  as_of: '2026-10-04T09:00:00+09:00', timetable_starts_on: '2027-01-01', timetable_ends_on: '2027-12-31',
  provider_name: { ja: 'GTFSデータリポジトリ', en: 'GTFS data repository' }, provider_url: 'https://gtfs-data.jp/', provider_licence_id: 'CC BY 4.0',
};

function extras(o: { defaultVisibility?: 'public' | 'invited_eta'; active?: boolean } = {}): PgExtras {
  return {
    operators: new Map([[OP, { slug: 'imp', name: { ja: 'バス', en: 'Bus' }, defaultVisibility: o.defaultVisibility ?? 'public' }]]),
    routes: new Map([['route-1', { slug: 'honsen', visibility: null, active: o.active ?? true, sortOrder: 0 }]]),
    slugHistory: [
      { kind: 'stop', slug: 'old-byoin', targetId: 'stop-2' },
      { kind: 'route', slug: 'old-honsen', targetId: 'route-1' },
    ],
    codes: [
      { code: 'k7q2abc', kind: 'stop', operatorId: OP, targetId: 'stop-2', revoked: false },
      { code: 'r1r1r1r', kind: 'route', operatorId: OP, targetId: 'route-1', revoked: false },
      { code: 'revoked', kind: 'stop', operatorId: OP, targetId: 'stop-1', revoked: true },
      { code: 'tombstn', kind: 'stop', operatorId: OP, targetId: null, revoked: false },
    ],
  };
}

const files: DatabaseSync[] = [];
function open(x: PgExtras = extras()): ImportedLookup {
  const path = join(root, `feed-${String(files.length)}.sqlite`);
  writeMergedTimetableFile(path, feed, x, attribution);
  const db = new DatabaseSync(path, { readOnly: true });
  files.push(db);
  return new ImportedLookup(() => db);
}
after(() => { for (const db of files) db.close(); rmSync(root, { recursive: true, force: true }); });
const lookup = open();

/**
 * Office rows only (imported ones are never in it), and the ids Postgres has
 * as imported. `claimed`: the imported operator is an Office operator now;
 * `deleted`: Postgres no longer has it.
 */
function snapshot(claimed = false, deleted = false): LiveSnapshot {
  const operators: LiveOperatorRow[] = claimed
    ? [{ id: OP, slug: 'imp-office', name: { ja: 'バス' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public' }]
    : [];
  return {
    loadedAt: NOW,
    operators, routes: [], stops: [], patterns: [], patternStops: [], trips: [], instances: [],
    staffRoles: [], driverVehicles: [], memberships: [], audienceRoutes: [], tripAudiences: [], subscriptions: [], followedStops: [],
    routeSlugHistory: [], stopSlugHistory: [], operatorSlugHistory: [], printSheets: [], publicCodes: [], catalogVersions: [],
    importedOperatorIds: claimed || deleted ? [] : [OP],
  };
}

describe('imported operators in the live directory (server#173)', () => {
  it('has the operator and its routes from the file, with feed key, ref and attribution', () => {
    const dir = new Directory(snapshot(), lookup);
    const op = dir.operators.get(OP);
    assert.deepEqual({ ...op, attribution: undefined }, {
      id: OP, slug: 'imp', name: { ja: 'バス', en: 'Bus' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public',
      attribution: undefined, feedKey: KEY, imported: true,
    });
    assert.equal(op?.attribution?.publisherName, '神河町');
    assert.equal(op.attribution.asOf, '2026-10-04T00:00:00.000Z');
    assert.deepEqual(dir.routes.get('route-1'), {
      id: 'route-1', operatorId: OP, slug: 'honsen', name: { ja: '本線' }, shortName: '1', color: null, textColor: null,
      visibility: null, active: true, ref: `${KEY}:R1`,
    });
  });

  it('finds stops, trips and patterns in the file, with Postgres ids', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.deepEqual(dir.stop('stop-2'), {
      id: 'stop-2', operatorId: OP, slug: 'byoin', name: { ja: '病院前' }, lon: 135.21, lat: 34.71, ref: `${KEY}:S2`,
    });
    assert.deepEqual(dir.trip('trip-1'), { id: 'trip-1', patternId: 'pattern-1', startTimeS: 28_800, headsign: null, vehicleId: null });
    assert.equal(dir.routeOfPattern('pattern-1'), 'route-1');
    assert.equal(dir.stop('stop-unknown'), undefined);
  });

  it('resolves public links, also earlier route and stop slugs', () => {
    const dir = new Directory(snapshot(), lookup);
    const current = dir.stopBySlug('imp', 'byoin');
    assert.equal(current?.row.id, 'stop-2');
    assert.equal(current.moved, false);
    const oldStop = dir.stopBySlug('imp', 'old-byoin');
    assert.equal(oldStop?.row.id, 'stop-2');
    assert.equal(oldStop.moved, true);
    assert.equal(dir.routeBySlug('imp', 'honsen')?.moved, false);
    const oldRoute = dir.routeBySlug('imp', 'old-honsen');
    assert.equal(oldRoute?.row.id, 'route-1');
    assert.equal(oldRoute.moved, true);
    assert.equal(dir.stopBySlug('imp', 'nowhere'), undefined);
    assert.equal(dir.routeBySlug('imp', 'old-byoin'), undefined, 'a stop\'s earlier slug is no route\'s');
  });

  it('resolves short codes; a revoked one or a tombstone still names the operator', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.equal(dir.byCode('stop', 'k7q2abc')?.slug, 'byoin');
    assert.equal(dir.byCode('route', 'r1r1r1r')?.slug, 'honsen');
    assert.equal(dir.byCode('route', 'k7q2abc'), undefined, 'a stop code is no route code');
    assert.equal(dir.byCode('stop', 'revoked'), undefined);
    assert.equal(dir.byCode('stop', 'tombstn'), undefined);
    assert.equal(dir.codeOperator('revoked')?.id, OP);
    assert.equal(dir.codeOperator('tombstn')?.id, OP);
    assert.equal(dir.codeOperator('unknown'), undefined);
  });

  it('access: a stop is as visible as the routes serving it', () => {
    assert.equal(new Directory(snapshot(), lookup).access.stopAccess(null, 'stop-1', NOW), 2);
    assert.equal(new Directory(snapshot(), lookup).access.patternAccess(null, 'pattern-1'), 2);
    const invited = open(extras({ defaultVisibility: 'invited_eta' }));
    assert.equal(new Directory(snapshot(), invited).access.stopAccess(null, 'stop-1', NOW), 0);
    assert.equal(new Directory(snapshot(), invited).publicOperator('imp'), undefined, 'no public route: not shown');
    const inactive = open(extras({ active: false }));
    assert.equal(new Directory(snapshot(), inactive).access.stopAccess(null, 'stop-1', NOW), 0);
    assert.equal(new Directory(snapshot(), lookup).publicOperator('imp')?.id, OP);
  });

  it('an operator claimed since the file was built: the Office row, nothing from the file', () => {
    const dir = new Directory(snapshot(true), lookup);
    assert.equal(dir.operators.get(OP)?.slug, 'imp-office');
    assert.equal(dir.operators.get(OP)?.imported, undefined);
    assert.equal(dir.routes.get('route-1'), undefined);
    assert.equal(dir.stop('stop-2'), undefined);
    assert.equal(dir.trip('trip-1'), undefined);
    assert.equal(dir.stopBySlug('imp-office', 'byoin'), undefined);
    assert.equal(dir.routeOfPattern('pattern-1'), undefined);
    assert.equal(dir.byCode('stop', 'k7q2abc'), undefined);
    assert.equal(dir.access.stopAccess(null, 'stop-1', NOW), 0);
  });

  it('an operator Postgres had no row for at the build (claimed or deleted): not imported', () => {
    const none = open({ ...extras(), operators: new Map() });
    const dir = new Directory(snapshot(), none);
    assert.equal(dir.operators.get(OP), undefined);
    assert.equal(dir.stop('stop-2'), undefined);
  });

  it('an operator deleted in Postgres since the build: gone at the next reload, though the file still has it', () => {
    const dir = new Directory(snapshot(false, true), lookup);
    assert.equal(dir.operators.get(OP), undefined);
    assert.equal(dir.routes.get('route-1'), undefined);
    assert.equal(dir.stop('stop-2'), undefined);
    assert.equal(dir.byCode('stop', 'k7q2abc'), undefined);
    assert.equal(dir.codeOperator('revoked'), undefined);
    assert.equal(dir.stopBySlug('imp', 'byoin'), undefined);
  });

  it('an operator with two feeds: one operator row (the first feed by key), the routes and codes of both', () => {
    const path = join(root, 'two-feeds.sqlite');
    const second: FeedSpec = {
      ...feed, key: `${KEY}-b`,
      stops: [{ gtfsId: 'S9', pgId: 'stop-9', slug: 'minato', name: { ja: '港' }, lat: 34.72, lon: 135.22 }],
      route: { gtfsId: 'R9', pgId: 'route-9', name: { ja: '港線' }, shortName: '9' },
      calendar: { ...feed.calendar, pgId: 'cal-9' },
      pattern: { key: 'p9', pgId: 'pattern-9', stops: [{ seq: 1, stop: 'S9', arrival: 0, departure: 0 }] },
      trips: [{ gtfsId: 'T9', pgId: 'trip-9', startTime: 30_000 }],
    };
    const x = extras();
    const both: PgExtras = {
      ...x,
      routes: new Map([...x.routes, ['route-9', { slug: 'minato', visibility: null, active: true, sortOrder: 1 }]]),
      codes: [...x.codes, { code: 'minato9', kind: 'stop', operatorId: OP, targetId: 'stop-9', revoked: false }],
    };
    writeMergedFeeds(path, [feed, second], both);
    const db = new DatabaseSync(path, { readOnly: true });
    files.push(db);
    const dir = new Directory(snapshot(), new ImportedLookup(() => db));
    assert.equal([...dir.operators.values()].filter((o) => o.id === OP).length, 1);
    assert.equal(dir.operators.get(OP)?.feedKey, KEY);
    assert.equal(dir.routes.get('route-9')?.ref, `${KEY}-b:R9`, 'a route\'s ref has its own feed\'s key');
    assert.equal(dir.byCode('stop', 'minato9')?.id, 'stop-9', 'a code of the second feed\'s stop');
    assert.equal(dir.byCode('stop', 'k7q2abc')?.id, 'stop-2');
  });

  it('a new file: the live hub builds its directory again with the file\'s operators', async () => {
    let db: DatabaseSync | null = null;
    const hub = new LiveHub({
      store: { loadLiveSnapshot: () => Promise.resolve(snapshot()), loadLiveInstances: () => Promise.resolve([]), listenLiveChanges: () => Promise.resolve(() => Promise.resolve()) },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60,
      imported: new ImportedLookup(() => db),
    });
    hub.importedChanged();
    assert.equal(hub.context(), null, 'nothing before the first load');
    await hub.reload();
    assert.equal(hub.context()?.dir.operators.get(OP), undefined, 'no file yet');
    let changes = 0;
    hub.onChange(() => { changes++; });
    db = files[0] ?? null;
    hub.importedChanged();
    assert.equal(hub.context()?.dir.operators.get(OP)?.slug, 'imp');
    assert.equal(changes, 1);
  });

  it('a file whose operators can\'t be read: no imported operators, the directory still builds', () => {
    const path = join(root, 'broken.sqlite');
    writeMergedTimetableFile(path, feed, extras(), attribution);
    const rw = new DatabaseSync(path);
    rw.exec(`update feed set attribution = '{not json'`);
    rw.close();
    const db = new DatabaseSync(path, { readOnly: true });
    files.push(db);
    const errors: string[] = [];
    const log = { ...silentLogger, error: (msg: string) => { errors.push(msg); } };
    const broken = new ImportedLookup(() => db, log);
    const dir = new Directory(snapshot(), broken);
    assert.equal(dir.operators.get(OP), undefined);
    new Directory(snapshot(), broken);
    assert.equal(errors.length, 1, 'logged once per file');
  });

  it('finds routes and stops by ref (server#174), only canonical refs and only imported now', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.equal(dir.idOfRef('route', `${KEY}:R1`), 'route-1');
    assert.equal(dir.idOfRef('stop', `${KEY}:S2`), 'stop-2');
    assert.equal(dir.idOfRef('stop', `${KEY}:R1`), undefined, 'not a ref of another kind');
    assert.equal(dir.idOfRef('stop', `${KEY}:S9`), undefined);
    assert.equal(dir.idOfRef('stop', '9000020282031-other:S2'), undefined, 'not another feed');
    assert.equal(dir.idOfRef('stop', `${KEY}:%53%32`), undefined, 'not a ref that is not canonical');
    assert.equal(new Directory(snapshot(true), lookup).idOfRef('route', `${KEY}:R1`), undefined, 'not a claimed operator');
  });

  it('gives an imported route\'s shapes (server#174), not an Office route\'s', () => {
    const dir = new Directory(snapshot(), lookup);
    assert.deepEqual(dir.routeShapes('route-1'), [{
      ref: `${KEY}:SH%201`, directions: [1], coordinates: [[135.2, 34.7], [135.205, 34.705], [135.21, 34.71]],
    }]);
    assert.equal(dir.routeShapes('route-unknown'), undefined);
    assert.equal(new Directory(snapshot(true), lookup).routeShapes('route-1'), undefined);
  });

  it('without a file: nothing, and no error', () => {
    const dir = new Directory(snapshot(), new ImportedLookup(() => null));
    assert.equal(dir.operators.size, 0);
    assert.equal(dir.stop('stop-2'), undefined);
    assert.equal(dir.access.stopAccess(null, 'stop-1', NOW), 0);
  });
});

describe('imported routes and stops by ref over HTTP (server#174)', () => {
  const RIDER = '0f000000-0000-4000-8000-00000000000a';
  const signer = new TokenSigner();

  async function app(l: ImportedLookup = lookup): Promise<(path: string, auth?: boolean) => Promise<Response>> {
    const hub = new LiveHub({
      store: { loadLiveSnapshot: () => Promise.resolve(snapshot()), loadLiveInstances: () => Promise.resolve([]), listenLiveChanges: () => Promise.resolve(() => Promise.resolve()) },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, imported: l,
    });
    await hub.reload();
    const a = new Hono();
    registerLiveRoutes(a, { hub, verifier: signer.verifier(), streams: new StreamRegistry(defaultStreamLimits), log: silentLogger });
    return (path, auth = false) => Promise.resolve(a.request(path, auth ? { headers: { Authorization: `Bearer ${signer.token(RIDER)}` } } : {}));
  }
  const seg = (ref: string): string => encodeURIComponent(ref);

  it('members: a route and a stop by ref, as by id', async () => {
    const get = await app();
    const route = await get(`/v1/live/routes/${seg(`${KEY}:R1`)}`, true);
    assert.equal(route.status, 200);
    assert.equal(((await route.json()) as RouteView).route.id, 'route-1');
    const stop = await get(`/v1/live/stops/${seg(`${KEY}:S2`)}`, true);
    assert.equal(stop.status, 200);
    assert.equal(((await stop.json()) as StopView).stop.ref, `${KEY}:S2`);
    assert.equal((await get(`/v1/live/stops/${seg(`${KEY}:S9`)}`, true)).status, 404, 'an unknown ref');
    assert.equal((await get(`/v1/live/stops/${seg(`${KEY}:R1`)}`, true)).status, 404, 'a route\'s ref as a stop');
    assert.equal((await get(`/v1/live/stops/${KEY}:S2`)).status, 401, 'still members only');
    assert.equal((await get(`/v1/live/routes/${seg(`${KEY}:R9`)}/stream`, true)).status, 404, 'a stream by an unknown ref');
  });

  it('a GTFS id that needs encoding: the ref encoded once more in the path', async () => {
    const odd: FeedSpec = {
      ...feed,
      stops: feed.stops.map((s) => (s.gtfsId === 'S2' ? { ...s, gtfsId: '病院 2/b' } : s)),
      pattern: { ...feed.pattern, stops: feed.pattern.stops.map((p) => (p.stop === 'S2' ? { ...p, stop: '病院 2/b' } : p)) },
    };
    const path = join(root, 'odd.sqlite');
    writeMergedTimetableFile(path, odd, extras(), attribution);
    const db = new DatabaseSync(path, { readOnly: true });
    files.push(db);
    const get = await app(new ImportedLookup(() => db));
    const ref = `${KEY}:${encodeURIComponent('病院 2/b')}`;
    const res = await get(`/v1/live/stops/${seg(ref)}`, true);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as StopView).stop.ref, ref);
  });

  it('shapes of a shown imported route, by ref; 404 for unknown and hidden routes', async () => {
    const get = await app();
    const res = await get(`/v1/public/shapes/routes/${seg(`${KEY}:R1`)}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=60, s-maxage=60');
    assert.deepEqual(await res.json(), {
      routeId: 'route-1', ref: `${KEY}:R1`,
      shapes: [{ ref: `${KEY}:SH%201`, directions: [1], coordinates: [[135.2, 34.7], [135.205, 34.705], [135.21, 34.71]] }],
    });
    assert.equal((await get(`/v1/public/shapes/routes/${seg(`${KEY}:R9`)}`)).status, 404);
    assert.equal((await get('/v1/public/shapes/routes/not-a-ref')).status, 404);
    const hidden = await app(open(extras({ active: false })));
    assert.equal((await hidden(`/v1/public/shapes/routes/${seg(`${KEY}:R1`)}`)).status, 404, 'an inactive route');
    const invited = await app(open(extras({ defaultVisibility: 'invited_eta' })));
    assert.equal((await invited(`/v1/public/shapes/routes/${seg(`${KEY}:R1`)}`)).status, 404, 'a route that is not public');
  });
});

