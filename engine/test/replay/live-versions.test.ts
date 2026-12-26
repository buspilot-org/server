/**
 * Catalog versions in the live API (server#253): the `versions` part, its
 * reload on a `catalog_version` notification, and
 * GET /v1/live/catalog-versions (access, 304, errors).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import { LiveHub, type Change } from '../../src/live/hub.ts';
import { defaultStreamLimits, StreamRegistry } from '../../src/live/streams.ts';
import type { CatalogVersionsView } from '../../src/live/versions.ts';
import { silentLogger } from '../../src/log.ts';
import { OPERATOR, ROUTE, Scenario } from './harness.ts';
import { AUDIENCE, MemoryLiveStore, TokenSigner, type LiveExtras } from './live.ts';
import { germanSchool } from './routes.ts';
import { atEveryStep } from './steps.ts';

const MEMBER = '0f000000-0000-4000-8000-00000000000a';
const OTHER = '0f000000-0000-4000-8000-00000000000b';
const EDITOR = '0f000000-0000-4000-8000-00000000000e';
const UNKNOWN = '00000000-0000-4000-8000-00000000dead';
const PATH = `/v1/live/catalog-versions?operators=${OPERATOR}`;

async function setup(extras: Partial<LiveExtras> = {}, opts: { failVersions?: boolean; maxAgeS?: number; versionsRetryMs?: number } = {}): Promise<{
  s: Scenario; live: MemoryLiveStore; hub: LiveHub; changes: Change[];
  get(path: string, uid?: string | null, headers?: Record<string, string>): Promise<Response>;
}> {
  const s = await Scenario.create(germanSchool([{ id: '00000000-0000-4000-8000-0000000007a1', serviceDate: '2026-11-27', start: '07:30' }]));
  const live = new MemoryLiveStore(s, {
    memberships: [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }],
    staffRoles: [{ operatorId: OPERATOR, userId: EDITOR, role: 'editor' }],
    ...extras,
  });
  const hub = new LiveHub({
    store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, staleAfterS: s.thresholds.staleAfterS,
    debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: opts.maxAgeS ?? 7 * 24 * 3600, slowReloadS: 900,
    ...(opts.versionsRetryMs === undefined ? {} : { versionsRetryMs: opts.versionsRetryMs }),
  });
  if (opts.failVersions) live.failPart = 'versions';
  await hub.reload();
  await hub.listen();
  const changes: Change[] = [];
  hub.onChange((c) => { changes.push(c); });
  const signer = new TokenSigner();
  const streams = new StreamRegistry({ ...defaultStreamLimits, minIntervalMs: 0 });
  const app = createApp({ engine: s.engine, log: silentLogger, live: { hub, verifier: signer.verifier(), streams, log: silentLogger, clientIpHeader: null } });
  const get = (path: string, uid: string | null = MEMBER, headers: Record<string, string> = {}): Promise<Response> =>
    Promise.resolve(app.request(path, { headers: { ...(uid ? { Authorization: `Bearer ${signer.token(uid)}` } : {}), ...headers } }));
  return { s, live, hub, changes, get };
}

const body = async (res: Response): Promise<CatalogVersionsView> => (await res.json()) as CatalogVersionsView;

describe('live API: catalog versions (server#253)', () => {
  it('a member gets the counters of its operator, 0 before any change; private, cacheable for 5 s', async () => {
    const t = await setup();
    const res = await t.get(PATH);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=5');
    assert.match(res.headers.get('vary') ?? '', /Authorization/);
    const b = await body(res);
    assert.equal(b.v, 1);
    assert.deepEqual(b.operators, { [OPERATOR]: { timetable: 0, places: 0, posts: 0 } });
  });

  it('a catalog_version notification reloads only the versions part, and no stream is woken', async () => {
    const t = await setup();
    t.live.partsLoaded = [];
    t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: 3, places: 1, posts: 7 }];
    t.live.notify('catalog_version');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(t.live.partsLoaded, [['versions']]);
    assert.deepEqual(t.changes, [], 'streams do not show versions');
    assert.deepEqual((await body(await t.get(PATH))).operators[OPERATOR], { timetable: 3, places: 1, posts: 7 });
  });

  it('a failed load after a notification is tried again on its own, and known as behind until then (server#113)', async () => {
    const t = await setup({}, { versionsRetryMs: 20 });
    assert.equal(t.hub.versionsBehindSince, null);
    let told = 0;
    t.hub.onVersionsChange(() => { told++; });
    t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: 3, places: 1, posts: 7 }];
    t.live.failPart = 'versions';
    t.live.notify('catalog_version');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(told, 0);
    assert.ok(t.hub.versionsBehindSince);
    t.live.failPart = null;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(told, 1);
    assert.equal(t.hub.versionsBehindSince, null);
    await t.hub.close();
  });

  it('one change after the other: behind only since the last good load began (server#113)', async () => {
    const t = await setup();
    const load = t.live.loadLiveSnapshot.bind(t.live);
    let loads = 0;
    // Every load takes 20 s, and another change comes during each but the last.
    t.live.loadLiveSnapshot = async (parts) => {
      const r = await load(parts);
      t.s.clock.set(new Date(t.s.clock.now().getTime() + 20_000));
      if (++loads < 5) t.live.notify('catalog_version');
      return r;
    };
    const behind: number[] = [];
    t.hub.onVersionsChange(() => { behind.push(t.s.clock.now().getTime() - (t.hub.versionsBehindSince ?? t.s.clock.now()).getTime()); });
    t.live.notify('catalog_version');
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(behind, [20_000, 20_000, 20_000, 20_000, 0]);
    await t.hub.close();
  });

  it('a change while only the rest of the first load failed is not lost (server#113)', async () => {
    const t = await setup();
    const hub = new LiveHub({ store: t.live, clock: t.s.clock, log: silentLogger, trips: () => t.s.engine.trips, staleAfterS: 60, debounceMs: 0, minReloadIntervalMs: 0 });
    t.live.failPart = 'schedule';
    await assert.rejects(hub.reload());
    await hub.listen();
    assert.equal(hub.versionsBehindSince, null);
    t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: 3, places: 1, posts: 7 }];
    t.live.notify('catalog_version');
    assert.ok(hub.versionsBehindSince);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hub.versionsBehindSince, null);
    await hub.close();
    await t.hub.close();
  });

  it('answers 304 while nothing changed, 200 with a new ETag after a change', async () => {
    const t = await setup();
    const tag = (await t.get(PATH)).headers.get('etag');
    assert.ok(tag);
    const again = await t.get(PATH, MEMBER, { 'If-None-Match': tag });
    assert.equal(again.status, 304);
    t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: 0, places: 0, posts: 1 }];
    await t.hub.reload(['versions']);
    const changed = await t.get(PATH, MEMBER, { 'If-None-Match': tag });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get('etag'), tag);
  });

  it('an operator the viewer may not see is left out exactly like an unknown one', async () => {
    const t = await setup();
    const hidden = await t.get(PATH, OTHER);
    const unknown = await t.get(`/v1/live/catalog-versions?operators=${UNKNOWN}`, OTHER);
    assert.equal(hidden.status, 200);
    assert.equal(unknown.status, 200);
    assert.equal(hidden.headers.get('etag'), unknown.headers.get('etag'));
    assert.deepEqual((await body(hidden)).operators, {});
    assert.deepEqual((await body(unknown)).operators, {});
    // Mixed: only the visible one.
    const both = await body(await t.get(`/v1/live/catalog-versions?operators=${UNKNOWN},${OPERATOR.toUpperCase()},${OPERATOR}`));
    assert.deepEqual(Object.keys(both.operators), [OPERATOR]);
  });

  it('staff see their operator; anyone sees an operator with an active public route', async () => {
    const t = await setup();
    assert.deepEqual(Object.keys((await body(await t.get(PATH, EDITOR))).operators), [OPERATOR], 'staff');
    const pub = await setup({ visibility: 'public' });
    assert.deepEqual(Object.keys((await body(await pub.get(PATH, OTHER))).operators), [OPERATOR], 'public route');
    const inactive = await setup({ visibility: 'public', active: false });
    assert.deepEqual((await body(await inactive.get(PATH, OTHER))).operators, {}, 'inactive public route');
  });

  it('a revoked membership drops the operator after the change notification', async () => {
    const t = await setup();
    t.live.extras.memberships = [];
    t.live.notify('membership');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual((await body(await t.get(PATH))).operators, {});
  });

  it('401 without a token; 400 for a missing, malformed or too long list', async () => {
    const t = await setup();
    assert.equal((await t.get(PATH, null)).status, 401);
    const many = Array.from({ length: 101 }, (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`).join(',');
    for (const path of ['/v1/live/catalog-versions', '/v1/live/catalog-versions?operators=', `/v1/live/catalog-versions?operators=${OPERATOR},a%2Fb`,
      `/v1/live/catalog-versions?operators=${many}`]) {
      const res = await t.get(path);
      assert.equal(res.status, 400, path);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  });

  it('a failing versions load leaves the rest of the live API up; only catalog-versions answers 503', async () => {
    const t = await setup({}, { failVersions: true });
    assert.equal(t.hub.loaded, true);
    assert.equal(t.hub.fresh, true);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 200, 'routes still served');
    const res = await t.get(PATH);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    t.live.failPart = null;
    t.live.notify('catalog_version');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await t.get(PATH)).status, 200, 'back after a good load');
  });

  it('versions too old answer 503 there only; they do not make the directory stale', async () => {
    const t = await setup({}, { maxAgeS: 300 });
    t.live.failPart = 'versions';
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 1300_000));
    await t.hub.reload(['schedule', 'access', 'trips', 'follows', 'versions']);
    assert.equal(t.hub.fresh, true);
    assert.equal((await t.get(`/v1/live/routes/${ROUTE}`)).status, 200);
    assert.equal((await t.get(PATH)).status, 503, 'versions 1300 s old, over 300 + 900');
  });
});

describe('a reload of the live directory that is asked for during another', () => {
  it('is never lost, at whatever moment it comes', async () => {
    const t = await setup();
    await atEveryStep({
      start: () => t.hub.reload(['versions']),
      ask: async (steps) => {
        t.live.extras.catalogVersions = [{ operatorId: OPERATOR, timetable: steps + 1, places: 0, posts: 0 }];
        await t.hub.reload(['versions']);
        assert.equal((await body(await t.get(PATH))).operators[OPERATOR]?.timetable, steps + 1);
        assert.equal(t.hub.versionsBehindSince, null);
      },
    });
    await t.hub.close();
  });

  it('one with nothing to load does not stop those after it', async () => {
    const t = await setup();
    await t.hub.reload([]);
    t.live.partsLoaded = [];
    await t.hub.reload(['versions']);
    assert.deepEqual(t.live.partsLoaded, [['versions']]);
    await t.hub.close();
  });
});
