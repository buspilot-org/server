/**
 * Notices in the public API (server#454), over HTTP with a stand-in for the
 * database: reading a request, what an answer says, what is kept. What the
 * database decides: supabase/tests/95_api_notices_test.sql and
 * test/db/public-api-notices.test.ts. Answers are compared with
 * public-api.openapi.json.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import type { ApiKey } from '../../src/api/keys.ts';
import { ApiKeys } from '../../src/api/keys.ts';
import type { ApiNotice, ApiNoticeStore, NewNotice, NoticeChange, NoticeRow, NoticeWarning } from '../../src/api/notices.ts';
import { ApiNotices, InvalidNotice, newNoticeOf, noticeChangeOf } from '../../src/api/notices.ts';
import { mountPublicApi } from '../../src/http/public-api.ts';
import { Directory } from '../../src/live/directory.ts';
import type { LiveInstanceRow, LiveSnapshot } from '../../src/live/types.ts';
import type { ViewContext } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { assertDescribed, requestDescribed } from '../openapi.ts';

const NOW = new Date('2026-12-25T00:00:00Z');
const uuid = (n: number): string => `e4540000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [OP, ROUTE, OTHER_ROUTE, TRIP, OTHER_TRIP, GROUP_TRIP, OLD_TRIP] = [uuid(1), uuid(2), uuid(3), uuid(4), uuid(5), uuid(6), uuid(7)];

const notice = (n: number, over: Partial<NoticeRow> = {}): NoticeRow => ({
  id: uuid(100 + n), own: false, routeId: ROUTE, tripId: null, category: 'delay', title: { ja: '遅れ', en: 'Late' }, body: { ja: '約10分', en: 'About 10 minutes' }, state: 'published',
  publishedAt: '2026-12-24T23:50:00.123456+00:00', endsAt: null, updatedAt: '2026-12-24T23:50:00.123456+00:00', push: false, phones: null, ...over,
});

const trip = (id: string, routeId: string | null, serviceDate = '2026-12-25'): LiveInstanceRow => ({
  id, operatorId: OP, kind: 'live', tripId: null, patternId: null, routeId, serviceDate, status: serviceDate === '2026-12-25' ? 'active' : 'completed', vehicleId: null, visibleUntil: null,
  title: null, plannedStart: NOW, startedAt: NOW, endedAt: null, offRouteSince: null, stopEvents: [], plannedStops: [],
});

const snapshot: LiveSnapshot = {
  loadedAt: NOW, catalogVersions: [],
  operators: [{ id: OP, slug: 'op', name: { en: 'Op' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public' }],
  routes: [ROUTE, OTHER_ROUTE].map((id, n) => ({ id, operatorId: OP, slug: `r${String(n)}`, name: { en: 'R' }, shortName: null, color: null, textColor: null, visibility: null, active: true })),
  stops: [], patterns: [], patternStops: [], trips: [],
  instances: [trip(TRIP, ROUTE), trip(OTHER_TRIP, OTHER_ROUTE), trip(GROUP_TRIP, null), trip(OLD_TRIP, ROUTE, '2026-12-23')],
  staffRoles: [], driverVehicles: [], memberships: [], audienceRoutes: [], tripAudiences: [], subscriptions: [], followedStops: [], routeSlugHistory: [], stopSlugHistory: [],
  readableNames: [], printSheets: [], importedOperatorIds: [], publicCodes: [],
};

const text = (n: number): string => `bpk_${String(n).padStart(8, '0')}_${String(n).padStart(48, '0')}`;

interface Api { ask: (method: string, path: string, o?: { key?: number; body?: unknown; headers?: Record<string, string> }) => Promise<Response>; tick: (ms: number) => void; pushes: () => number; set: (keys: Partial<ApiKey>[]) => Promise<void>; raw: (r: Request) => Promise<Response> }

async function setup(store: Partial<ApiNoticeStore>, first: Partial<ApiKey>[] = [{}]): Promise<Api> {
  let ms = NOW.getTime();
  let pushes = 0;
  let rows = first;
  const fail = (): Promise<never> => Promise.reject(new Error('not expected'));
  const keys = new ApiKeys({
    store: {
      apiKeysInUse: () => Promise.resolve(rows.map((k, n) => ({
        id: `key-${String(n)}`, operatorId: OP, hash: createHash('sha256').update(text(n)).digest('hex'),
        permissions: ['notices:read', 'notices:publish'], allRoutes: true, routeIds: [], expiresAt: null, planAllows: true, ...k,
      }))),
      apiNames: () => Promise.resolve({ vehicles: new Map(), gtfsRoutes: new Map() }),
      addApiKeyRequests: () => Promise.resolve(), listenApiKeys: () => Promise.resolve(() => Promise.resolve()),
    },
    log: silentLogger, now: () => NOW, maxAgeS: 300,
  });
  await keys.reload();
  const dir = new Directory(snapshot);
  const app = new Hono();
  mountPublicApi(app, {
    host: null, log: silentLogger,
    deps: {
      keys, log: silentLogger, clientIpHeader: null, nowMs: () => ms,
      notices: new ApiNotices({ store: { notices: fail, create: fail, change: fail, withdraw: fail, ...store }, nowMs: () => ms, onPush: () => { pushes++; } }),
      hub: { fresh: true, context: (): ViewContext => ({ dir, now: NOW, staleAfterS: 120, runtime: () => undefined, fix: () => undefined, atStartStop: () => undefined }) },
    },
  });
  return {
    ask: async (method, path, o = {}) => await app.request(`/api/v1${path}`, {
      method, headers: { Authorization: `Bearer ${text(o.key ?? 0)}`, ...o.headers }, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    }),
    tick: (n) => { ms += n; }, pushes: () => pushes,
    set: async (k) => { rows = k; await keys.reload(); },
    raw: async (r) => await app.request(r),
  };
}

const NEW = { target: { route: ROUTE }, category: 'delay', title: { ja: '遅れ', en: 'Late' }, body: { ja: '約10分', en: 'About 10 minutes' } };
const IDEM = { 'Idempotency-Key': 'snow-1' };

describe('public API: reading notices (server#454)', () => {
  it('says only what is described: target, state, times; the phones of a push only for its own, and few only as "fewer than five"', async () => {
    const s = await setup({
      notices: () => Promise.resolve([
        notice(1, { own: true, push: true, phones: 5 }), notice(2, { own: true, push: true, phones: 4 }), notice(3, { own: true, push: true, phones: 0 }),
        notice(4, { own: true, push: true }), notice(5, { own: true }), notice(6, { push: true, phones: 900 }),
        notice(7, { own: true, routeId: null, state: 'draft', publishedAt: null, endsAt: '2027-01-01T00:00:00+09:00' }),
      ]),
    });
    const { notices } = await assertDescribed('/notices', await s.ask('GET', '/notices')) as { notices: ApiNotice[] };
    assert.deepEqual(notices.map((n) => n.push), [
      { phones: 5, fewerThanFive: false }, { phones: null, fewerThanFive: true }, { phones: null, fewerThanFive: true }, { phones: null, fewerThanFive: false }, null, null, null,
    ]);
    assert.deepEqual(notices[0]?.target, { members: false, route: ROUTE, trip: null });
    assert.deepEqual([notices[6]?.target, notices[6]?.publishedAt, notices[6]?.endsAt], [{ members: true, route: null, trip: null }, null, '2026-12-31T15:00:00.000Z']);
    assert.equal(notices[0].publishedAt, '2026-12-24T23:50:00.123Z');
  });

  it("a crew's late message only with a trip that the key is shown, in the list and alone", async () => {
    const all = [notice(1, { tripId: TRIP }), notice(2, { tripId: OTHER_TRIP, routeId: OTHER_ROUTE }), notice(3, { tripId: GROUP_TRIP, routeId: null }), notice(4, { tripId: OLD_TRIP }), notice(5, { tripId: uuid(99) })];
    const s = await setup({ notices: (_key, id) => Promise.resolve(all.filter((n) => id === null || n.id === id)) }, [{}, { allRoutes: false, routeIds: [OTHER_ROUTE] }]);
    const trips = async (key: number): Promise<(string | null)[]> => (await assertDescribed('/notices', await s.ask('GET', '/notices', { key })) as { notices: ApiNotice[] }).notices.map((n) => n.target.trip);
    assert.deepEqual(await trips(0), [TRIP, OTHER_TRIP]);
    assert.deepEqual(await trips(1), [OTHER_TRIP]);
    for (const [n, status] of [[1, 200], [2, 200], [3, 404], [4, 404], [5, 404], [6, 404]] as const) {
      const r = await s.ask('GET', `/notices/${uuid(100 + n)}`);
      assert.equal(r.status, status, String(n));
      await assertDescribed('/notices/{id}', r);
    }
    assert.equal((await s.ask('GET', `/notices/${uuid(101)}`, { key: 1 })).status, 404);
    assert.equal((await s.ask('GET', '/notices/x')).status, 404);
  });

  it('the list is kept for 10 seconds per key; not after a write of the operator, not when the key was given less, not after an error', async () => {
    let reads = 0;
    let broken = false;
    const s = await setup({
      notices: () => { reads++; return broken ? Promise.reject(new Error('down')) : Promise.resolve([notice(1)]); },
      withdraw: () => Promise.resolve({ status: 'ok' }),
    }, [{}, {}]);
    const list = async (key = 0): Promise<number> => (await s.ask('GET', '/notices', { key })).status;
    await Promise.all([list(), list(), list()]);
    assert.equal(reads, 1);
    await list(1);
    assert.equal(reads, 2, 'each key has its own');
    s.tick(10_000);
    await list();
    assert.equal(reads, 3);
    await s.ask('POST', `/notices/${uuid(101)}/withdraw`, { key: 1 });
    await list();
    assert.equal(reads, 4);
    await s.set([{ allRoutes: false, routeIds: [ROUTE] }, {}]);
    await list();
    assert.equal(reads, 5);
    broken = true;
    s.tick(10_000);
    assert.equal(await list(), 503);
    broken = false;
    assert.equal(await list(), 200);
  });

  it('few use the database at once, and a long queue is refused instead of growing', async () => {
    let open = 0;
    let most = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    // Five other operators: OP's key asks far too much, and theirs still get their answers.
    const others = [1, 2, 3, 4, 5].map((n) => ({ operatorId: uuid(900 + n) }));
    const s = await setup({ notices: async (_k, id) => { most = Math.max(most, ++open); await gate; open--; return id === null ? [] : [notice(1, { id })]; } }, [{}, ...others]);
    const asked = Array.from({ length: 35 }, (_, n) => s.ask('GET', `/notices/${uuid(n)}`));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([open, most], [1, 1], 'one operator uses one at a time');
    const theirs = others.map((_, n) => s.ask('GET', `/notices/${uuid(n)}`, { key: n + 1 }));
    await new Promise((r) => setTimeout(r, 20));
    release();
    const count = async (all: Promise<Response>[], status: number): Promise<number> => (await Promise.all(all)).filter((r) => r.status === status).length;
    assert.deepEqual([await count(asked, 200), await count(asked, 503)], [15, 20]);
    assert.equal(await count(theirs, 200), 5);
    assert.equal(most, 2);
  });

  it('a list asked for many times at once is written out once a second', async () => {
    let written = 0;
    const n = notice(1);
    const title = n.title;
    Object.defineProperty(n, 'title', { enumerable: true, get: () => { written++; return title; } });
    const s = await setup({ notices: () => Promise.resolve([n]) });
    await Promise.all(Array.from({ length: 30 }, () => s.ask('GET', '/notices')));
    assert.equal(written, 1);
    s.tick(1000);
    await s.ask('GET', '/notices');
    assert.equal(written, 2);
  });

  it('a body that does not arrive in time: 400, and it says so', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = await setup({});
    const body = new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode('{"title":')); } });
    const asked = s.raw(new Request('http://x/api/v1/notices', { method: 'POST', headers: { 'Authorization': `Bearer ${text(0)}`, 'Idempotency-Key': 'k' }, body, duplex: 'half' }));
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(10_000);
    const r = await asked;
    assert.equal(r.status, 400);
    assert.match((await r.json() as { detail: string }).detail, /within 10 seconds/);
  });
});

describe('public API: writing notices (server#454)', () => {
  it('creates: 201 with the notice and warnings; pushes at once only when it is published now with a push, and never for a repeated request', async () => {
    const got: { hashes: { idempotency: string; request: string }; n: NewNotice }[] = [];
    let repeated = false;
    const s = await setup({ create: (_k, hashes, n) => { got.push({ hashes, n }); return Promise.resolve({ status: 'ok', repeated, notice: notice(1, { own: true, category: n.category, title: n.title, push: n.push }) }); } });
    const create = async (over: object = {}, headers: Record<string, string> = IDEM): Promise<{ notice: ApiNotice; warnings: NoticeWarning[] }> => {
      const r = await s.ask('POST', '/notices', { body: { ...NEW, ...over }, headers });
      assert.equal(r.status, 201);
      assert.equal(r.headers.get('Cache-Control'), 'no-store');
      return await assertDescribed('/notices', r, 'post') as { notice: ApiNotice; warnings: NoticeWarning[] };
    };
    assert.deepEqual((await create()).warnings, []);
    assert.deepEqual(got[0]?.n, { routeId: ROUTE, category: 'delay', title: NEW.title, body: NEW.body, endsAt: null, push: false, publish: false });
    assert.equal(got[0].hashes.idempotency, createHash('sha256').update('snow-1').digest('hex'), 'only a hash of it is stored');
    const snow = await create({ category: 'cancellation', title: { ja: ' 運休 ' }, endsAt: '2027-01-16T00:00:00+09:00', push: true });
    assert.deepEqual(snow.warnings.map((w) => w.code), ['language_missing', 'trips_still_planned']);
    assert.match(snow.warnings[0]?.detail ?? '', /in: en\./);
    assert.deepEqual([got[1]?.n.title, got[1]?.n.endsAt], [{ ja: '運休' }, '2027-01-15T15:00:00.000Z']);
    assert.equal(s.pushes(), 0, 'a draft');
    await create({ publish: true });
    assert.equal(s.pushes(), 0, 'without a push');
    await create({ publish: true, push: true });
    assert.equal(s.pushes(), 1);
    repeated = true;
    await create({ publish: true, push: true });
    assert.equal(s.pushes(), 1);
    // The same content in another order, and times written differently, are the same request.
    repeated = false;
    await create({ body: { en: 'About 10 minutes', ja: '約10分' }, endsAt: '2027-01-01T00:00:00Z' });
    await create({ body: { ja: '約10分', en: 'About 10 minutes' }, endsAt: '2027-01-01T09:00:00+09:00' });
    assert.equal(got.at(-1)?.hashes.request, got.at(-2)?.hashes.request);
    await create({ endsAt: '2027-01-01T00:00:01Z' });
    assert.notEqual(got.at(-1)?.hashes.request, got.at(-2)?.hashes.request);
  });

  it('changes only what was sent; withdraws without a body', async () => {
    const got: NoticeChange[] = [];
    const s = await setup({ change: (_k, _id, c) => { got.push(c); return Promise.resolve({ status: 'ok', notice: notice(1, { own: true }) }); }, withdraw: () => Promise.resolve({ status: 'ok' }) });
    for (const body of [{ title: { ja: '運休' } }, { endsAt: null }, { body: { en: 'x' }, endsAt: '2027-01-01T00:00:00Z' }]) {
      assert.ok(requestDescribed('/notices/{id}', 'patch', body));
      const r = await s.ask('PATCH', `/notices/${uuid(101)}`, { body });
      assert.equal(r.status, 200);
      await assertDescribed('/notices/{id}', r, 'patch');
    }
    assert.deepEqual(got, [{ title: { ja: '運休' } }, { endsAt: null }, { body: { en: 'x' }, endsAt: '2027-01-01T00:00:00.000Z' }]);
    const gone = await s.ask('POST', `/notices/${uuid(101)}/withdraw`);
    assert.equal(gone.status, 204);
    await assertDescribed('/notices/{id}/withdraw', gone, 'post');
  });

  it('names the field that is wrong; what the OpenAPI file forbids is refused', () => {
    const fieldOf = (run: () => unknown): string | null | undefined => {
      try { run(); } catch (err) {
        assert.ok(err instanceof InvalidNotice, String(err));
        assert.ok(err.message.length > 10);
        return err.field;
      }
      return undefined;
    };
    const long = (n: number): string => '😀'.repeat(n);
    // The third: the file says so too (it cannot say everything).
    const wrong: [object | null, string | null, boolean][] = [
      [null, null, true], [{ ...NEW, publsh: true }, 'publsh', true], [{ ...NEW, endAt: null }, 'endAt', true],
      [{ ...NEW, target: undefined }, 'target', false], [{ ...NEW, target: {} }, 'target', true], [{ ...NEW, target: { members: false } }, 'target', true],
      [{ ...NEW, target: { route: 'x' } }, 'target', true], [{ ...NEW, target: { route: ROUTE, members: true } }, 'target', true], [{ ...NEW, target: { trip: TRIP } }, 'target.trip', true],
      [{ ...NEW, category: 'party' }, 'category', true], [{ ...NEW, category: 'cancellation' }, 'endsAt', false],
      [{ ...NEW, title: 'Late' }, 'title', true], [{ ...NEW, title: {} }, 'title', true], [{ ...NEW, title: { ja: '  ' } }, 'title.ja', false], [{ ...NEW, title: { ja: 1 } }, 'title.ja', true],
      [{ ...NEW, title: { Japanese: 'x' } }, 'title', false], [{ ...NEW, title: { ja: long(201) } }, 'title.ja', true], [{ ...NEW, title: { ja: 'a\nb' } }, 'title.ja', false],
      [{ ...NEW, title: Object.fromEntries('abcdefghijk'.split('').map((c) => [`a${c}`, 'x'])) }, 'title', true],
      [{ ...NEW, body: { en: long(10_001) } }, 'body.en', true], [{ ...NEW, body: { en: 'a\u0000b' } }, 'body.en', false], [{ ...NEW, body: { en: 'a\ud800b' } }, 'body.en', false],
      [{ ...NEW, endsAt: '2027-01-01' }, 'endsAt', true], [{ ...NEW, endsAt: '2027-01-01T00:00:00' }, 'endsAt', true], [{ ...NEW, endsAt: '2027-02-30T00:00:00Z' }, 'endsAt', false], [{ ...NEW, endsAt: 1 }, 'endsAt', true],
      [{ ...NEW, push: 'true' }, 'push', true], [{ ...NEW, publish: 1 }, 'publish', true],
    ];
    for (const [body, field, inFile] of wrong) {
      assert.equal(fieldOf(() => newNoticeOf(body)), field, JSON.stringify(body).slice(0, 100));
      if (inFile) assert.ok(!requestDescribed('/notices', 'post', body), `the file allows ${JSON.stringify(body).slice(0, 100)}`);
    }
    for (const body of [NEW, { ...NEW, target: { members: true }, push: true, publish: false, endsAt: null }, { ...NEW, title: { ja: long(200) }, body: { ja: `${long(9_997)}\n\t` + 'x' } }]) {
      assert.ok(requestDescribed('/notices', 'post', body));
      newNoticeOf(body);
    }
    assert.equal(fieldOf(() => noticeChangeOf({})), null);
    assert.equal(fieldOf(() => noticeChangeOf({ publish: true })), 'publish');
    assert.equal(fieldOf(() => noticeChangeOf({ title: null })), 'title');
    assert.equal(newNoticeOf({ ...NEW, endsAt: '2028-02-29T23:59:59+09:00' }).endsAt, '2028-02-29T14:59:59.000Z');
  });
});
