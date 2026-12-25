/**
 * The frame of the public API (server#452) over HTTP: the key check, limits,
 * errors, the host name, and every answer compared with
 * public-api.openapi.json.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { describe, it } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { ApiKey } from '../../src/api/keys.ts';
import { ApiKeys } from '../../src/api/keys.ts';
import type { ApiNoticeStore } from '../../src/api/notices.ts';
import { ApiNotices } from '../../src/api/notices.ts';
import type { PublicApiLimits } from '../../src/http/public-api.ts';
import { defaultPublicApiLimits, mountPublicApi } from '../../src/http/public-api.ts';
import type { ViewContext } from '../../src/live/views.ts';
import type { LogFields, Logger } from '../../src/log.ts';
import { noNotices } from '../notices.ts';
import { assertDescribed, checkExamples, describedCodes, describedOperations } from '../openapi.ts';

const HOST = 'api.example.org';
const START = Date.parse('2026-12-25T00:00:00Z');
const text = (n: number): string => `bpk_${String(n).padStart(8, '0')}_${String(n).padStart(48, '0')}`;
const ROUTE = '6b1f0c1e-5d0a-4c5e-9a43-0f6f5a1d2c3b';
const row = (n: number, over: Partial<ApiKey> = {}): ApiKey => ({
  id: `key-${String(n)}`, operatorId: 'op-1', hash: createHash('sha256').update(text(n)).digest('hex'),
  permissions: ['trips:read'], allRoutes: true, routeIds: [], expiresAt: null, planAllows: true, ...over,
});

interface Setup {
  app: Hono;
  /** A request to the API's host name; `key` null: no Authorization header. */
  get: (path: string, key?: string | null, headers?: Record<string, string>, method?: string, body?: string) => Promise<Response>;
  tick: (ms: number) => void;
  counts: () => Promise<Record<string, number>>;
  hub: { fresh: boolean; ctx: ViewContext | null };
  logged: string[];
  reload: () => Promise<void>;
}

async function setup(rows: ApiKey[], o: { limits?: Partial<PublicApiLimits>; ipHeader?: string | null; on?: boolean; notices?: Partial<ApiNoticeStore> } = {}): Promise<Setup> {
  let now = START;
  const written = new Map<string, number>();
  const logged: string[] = [];
  const write = (msg: string, fields?: LogFields): void => { logged.push(JSON.stringify([msg, fields])); };
  const log: Logger = { debug: write, info: write, warn: write, error: write };
  const keys = new ApiKeys({
    store: {
      apiKeysInUse: () => Promise.resolve(rows),
      apiNames: () => Promise.resolve({ vehicles: new Map(), gtfsRoutes: new Map() }),
      addApiKeyRequests: (counts) => { for (const c of counts) written.set(c.key, (written.get(c.key) ?? 0) + c.requests); return Promise.resolve(); },
      listenApiKeys: () => Promise.resolve(() => Promise.resolve()),
    },
    log, now: () => new Date(now), maxAgeS: 300,
  });
  await keys.reload();
  const operators = new Map([
    ['op-1', { name: { ja: 'みほんホテル', en: 'Mihon Hotel' }, timezone: 'Asia/Tokyo' }],
    ['op-2', { name: { en: 'Other' }, timezone: 'Europe/Berlin' }],
  ]);
  const hub = { fresh: true, ctx: { dir: { operators } } as unknown as ViewContext | null, context(): ViewContext | null { return this.ctx; } };
  const app = new Hono();
  mountPublicApi(app, {
    host: HOST, log,
    deps: o.on === false ? null : {
      keys, hub, notices: new ApiNotices({ store: { ...noNotices, ...o.notices }, nowMs: () => now }), log, clientIpHeader: o.ipHeader === undefined ? 'cf-connecting-ip' : o.ipHeader,
      limits: { ...defaultPublicApiLimits, ...o.limits }, nowMs: () => now,
    },
  });
  // Stand-ins for the engine's own addresses.
  app.get('/healthz', (c) => c.text('internal'));
  app.all('/v1/*', (c) => c.text('internal'));
  return {
    app, hub, logged,
    get: async (path, key = text(1), headers = {}, method = 'GET', body) => await app.request(`https://${HOST}${path}`, {
      method, ...(body === undefined ? {} : { body }), headers: { 'CF-Connecting-IP': '192.0.2.1', ...(key === null ? {} : { Authorization: `Bearer ${key}` }), ...headers },
    }),
    tick: (ms) => { now += ms; },
    counts: async () => { await keys.flush(); return Object.fromEntries(written); },
    reload: () => keys.reload(),
  };
}

const seenCodes = new Set<string>();

/** The answer is the error `code`, as the OpenAPI file describes it. */
async function assertProblem(r: Response, status: number, code: string, path = '/operator', method = 'get'): Promise<void> {
  const copy = r.clone();
  const body = await assertDescribed(path, r, method) as { status: number; code: string };
  assert.deepEqual([r.status, body.status, body.code], [status, status, code]);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  seenCodes.add(code);
  assert.ok(!(await copy.text()).includes('bpk_'), 'never a key');
}

describe('public API: the frame (server#452)', () => {
  it('GET /v1/operator: the operator and what the key may do, as described', async () => {
    const s = await setup([
      row(1, { permissions: ['trips:read', 'positions:read'] }),
      row(2, { operatorId: 'op-2', allRoutes: false, routeIds: [ROUTE], expiresAt: new Date('2027-12-31T15:00:00Z') }),
      row(3, { allRoutes: false }),
    ]);
    const first = await s.get('/v1/operator');
    assert.equal(first.status, 200);
    assert.deepEqual(await assertDescribed('/operator', first), {
      name: { ja: 'みほんホテル', en: 'Mihon Hotel' }, timezone: 'Asia/Tokyo',
      key: { permissions: ['trips:read', 'positions:read'], allRoutes: true, routeIds: null, expiresAt: null },
    });
    assert.deepEqual(await assertDescribed('/operator', await s.get('/v1/operator', text(2))), {
      name: { en: 'Other' }, timezone: 'Europe/Berlin',
      key: { permissions: ['trips:read'], allRoutes: false, routeIds: [ROUTE], expiresAt: '2027-12-31T15:00:00.000Z' },
    });
    const none = await assertDescribed('/operator', await s.get('/v1/operator', text(3))) as { key: object };
    assert.deepEqual(none.key, { permissions: ['trips:read'], allRoutes: false, routeIds: [], expiresAt: null }, 'no route left: none, never all');
  });

  it('an ETag: 304 while nothing changed, never shared between keys by a cache', async () => {
    const s = await setup([row(1)]);
    const first = await s.get('/v1/operator');
    const tag = first.headers.get('ETag') ?? '';
    assert.equal(first.headers.get('Cache-Control'), 'private, no-cache');
    assert.equal(first.headers.get('Vary'), 'Authorization');
    for (const sent of [tag, `W/${tag}`, `"x", ${tag}`]) {
      const again = await s.get('/v1/operator', text(1), { 'If-None-Match': sent });
      assert.equal(again.status, 304);
      await assertDescribed('/operator', again);
    }
    assert.equal((await s.get('/v1/operator', text(1), { 'If-None-Match': '"x"' })).status, 200);
    assert.equal((await s.get('/v1/operator', text(9), { 'If-None-Match': tag })).status, 401);
  });

  it('401: no key, and the same answer for unknown, malformed and expired ones', async () => {
    const s = await setup([row(1, { expiresAt: new Date(START + 1000) })]);
    await assertProblem(await s.get('/v1/operator', null), 401, 'key_missing');
    await assertProblem(await s.get('/v1/operator', null, { Authorization: `Basic ${text(1)}` }), 401, 'key_missing');
    await assertProblem(await s.get(`/v1/operator?key=${text(1)}&access_token=${text(1)}`, null, { 'X-Api-Key': text(1) }), 401, 'key_missing');
    const unknown = await s.get('/v1/operator', text(2));
    const headers = [...unknown.headers];
    const same = await unknown.clone().text();
    await assertProblem(unknown, 401, 'key_invalid');
    assert.equal(await (await s.get('/v1/operator', 'nonsense')).text(), same);
    assert.equal((await s.get('/v1/operator')).status, 200);
    s.tick(1000);
    const expired = await s.get('/v1/operator');
    assert.equal(expired.status, 401);
    assert.equal(await expired.text(), same);
    assert.deepEqual([...expired.headers], headers);
    assert.deepEqual(await s.counts(), { 'key-1': 1 }, 'only requests with a key that works are counted');
  });

  it('403 without the plan, counted and limited like others', async () => {
    const s = await setup([row(1, { planAllows: false })], { limits: { perKey: { perSecond: 1, burst: 1 } } });
    await assertProblem(await s.get('/v1/operator'), 403, 'plan_required');
    await assertProblem(await s.get('/v1/operator'), 429, 'rate_limited');
    assert.deepEqual(await s.counts(), { 'key-1': 2 });
  });

  it('403 without the permission for the address, not counted in the ceiling; a key for notices only still learns what it may do', async () => {
    const s = await setup([row(1, { permissions: ['notices:read'] }), row(2)], { limits: { total: { perSecond: 1, burst: 1 } } });
    for (const [asked, path] of [['/v1/routes', '/routes'], ['/v1/trips', '/trips'], [`/v1/trips/${ROUTE}`, '/trips/{id}']] as const) {
      await assertProblem(await s.get(asked), 403, 'permission_required', path);
    }
    assert.equal((await s.get('/v1/operator')).status, 200);
  });

  it('400 for a parameter with a wrong value or there twice; unknown parameters are ignored', async () => {
    const s = await setup([row(1)]);
    for (const query of ['status=', 'status=running', 'status=ACTIVE', 'status=active&status=planned', `route=${ROUTE}&route=${ROUTE}`]) {
      await assertProblem(await s.get(`/v1/trips?${query}`), 400, 'invalid_parameter', '/trips');
    }
    assert.equal((await s.get('/v1/operator?status=x')).status, 200);
  });

  it('503 when the keys could not be read for too long, also for unknown keys, and when the data is old', async () => {
    const s = await setup([row(1)]);
    s.tick(301_000);
    await assertProblem(await s.get('/v1/operator'), 503, 'unavailable');
    await assertProblem(await s.get('/v1/operator', text(2)), 503, 'unavailable');
    await s.reload();
    assert.equal((await s.get('/v1/operator')).status, 200);
    s.hub.fresh = false;
    await assertProblem(await s.get('/v1/operator'), 503, 'unavailable');
    s.hub.fresh = true;
    s.hub.ctx = null;
    await assertProblem(await s.get('/v1/operator'), 503, 'unavailable');
  });

  it('60 requests a minute per key, then 429 with Retry-After; other keys go on', async () => {
    const s = await setup([row(1), row(2)]);
    for (let i = 0; i < 60; i++) assert.equal((await s.get('/v1/operator')).status, 200);
    const r = await s.get('/v1/operator');
    assert.equal(r.headers.get('Retry-After'), '1');
    await assertProblem(r, 429, 'rate_limited');
    assert.equal((await s.get('/v1/operator', text(2))).status, 200);
    s.tick(1000);
    assert.equal((await s.get('/v1/operator')).status, 200);
    assert.equal((await s.get('/v1/operator')).status, 429);
  });

  it('wrong and missing keys: 20 a minute per address (IPv6: per /64), never in the way of a key that works', async () => {
    const s = await setup([row(1)]);
    const from = (ip: string, key: string | null): Promise<Response> => s.get('/v1/operator', key, { 'CF-Connecting-IP': ip });
    for (let i = 0; i < 20; i++) assert.equal((await from('192.0.2.1', i % 2 ? null : text(2))).status, 401);
    const r = await from('192.0.2.1', text(2));
    assert.equal(r.headers.get('Retry-After'), '3');
    await assertProblem(r, 429, 'rate_limited');
    assert.equal((await from('192.0.2.1', null)).status, 429);
    assert.equal((await from('192.0.2.1', text(1))).status, 200);
    assert.equal((await from('192.0.2.2', text(2))).status, 401);
    // The proxy adds the last entry; the ones before it are the client's own words.
    assert.equal((await from('198.51.100.7, 192.0.2.1', text(2))).status, 429);
    for (let i = 0; i < 20; i++) await from(`2001:db8::${String(i)}`, text(2));
    assert.equal((await from('2001:db8::ffff', text(2))).status, 429);
    s.tick(3000);
    assert.equal((await from('192.0.2.1', text(2))).status, 401);
  });

  it('without a trusted proxy header there is no limit per address, and no shared one that would lock everybody out', async () => {
    const s = await setup([row(1)], { ipHeader: null });
    for (let i = 0; i < 50; i++) assert.equal((await s.get('/v1/operator', text(2))).status, 401);
  });

  it('one ceiling for all keys; wrong keys and refused requests do not use it up', async () => {
    const s = await setup([row(1), row(2), row(3), row(4, { planAllows: false })], {
      limits: { total: { perSecond: 2, burst: 3 }, perKey: { perSecond: 1, burst: 2 } }, ipHeader: null,
    });
    for (let i = 0; i < 10; i++) { await s.get('/v1/operator', text(9)); await s.get('/v1/operator', text(4)); }
    assert.deepEqual([(await s.get('/v1/operator')).status, (await s.get('/v1/operator')).status], [200, 200]);
    for (let i = 0; i < 5; i++) await assertProblem(await s.get('/v1/operator'), 429, 'rate_limited');
    assert.equal((await s.get('/v1/operator', text(2))).status, 200);
    await assertProblem(await s.get('/v1/operator', text(3)), 429, 'api_busy');
    s.tick(500);
    assert.equal((await s.get('/v1/operator', text(3))).status, 200);
  });

  it("the API's host name shows nothing else", async () => {
    const s = await setup([row(1)]);
    const paths = [
      '/', '/healthz', '/v1/live/routes/x', '/v1/public/areas', '/v1/staff/operators/x/status', '/v1/positions', '/api/v1/operator',
      '/v1/operator/', '/v1/operators', '//v1/operator', '/v1/../healthz', '/V1/operator',
    ];
    for (const path of paths) {
      for (const method of ['GET', 'POST', 'OPTIONS']) await assertProblem(await s.get(path, text(1), {}, method), 404, 'not_found');
    }
    await assertProblem(await s.get('/v1/operator', text(1), {}, 'POST'), 404, 'not_found');
    for (const url of [`https://${HOST.toUpperCase()}/healthz`, `https://${HOST}:8443/healthz`, `https://${HOST}./healthz`]) {
      assert.equal((await s.app.request(url)).status, 404, url);
    }
    assert.equal((await s.app.request('https://engine.example.org/healthz', { headers: { Host: `${HOST}:443` } })).status, 404);
    assert.equal((await s.app.request('https://engine.example.org/healthz')).status, 200);
    assert.equal((await s.app.request(`https://x.${HOST}/healthz`)).status, 200);
  });

  it("on the engine's own host only below /api", async () => {
    const s = await setup([row(1)]);
    const headers = { Authorization: `Bearer ${text(1)}` };
    await assertDescribed('/operator', await s.app.request('https://engine.example.org/api/v1/operator', { headers }));
    assert.equal(await (await s.app.request('https://engine.example.org/v1/operator', { headers })).text(), 'internal');
    await assertProblem(await s.app.request('https://engine.example.org/api/v1/healthz', { headers }), 404, 'not_found');
  });

  it('off: no address of it on the engine, and its host name still answers 404 to everything', async () => {
    const s = await setup([row(1)], { on: false });
    for (const path of ['/v1/operator', '/healthz', '/v1/live/routes/x']) await assertProblem(await s.get(path), 404, 'not_found');
    assert.equal((await s.app.request('https://engine.example.org/api/v1/operator', { headers: { Authorization: `Bearer ${text(1)}` } })).status, 404);
    assert.equal((await s.app.request('https://engine.example.org/healthz')).status, 200);
  });

  it('no CORS headers, also for a preflight', async () => {
    const s = await setup([row(1)]);
    const origin = { Origin: 'https://www.example.org', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' };
    for (const r of [await s.get('/v1/operator', text(1), origin), await s.get('/v1/operator', null, origin, 'OPTIONS')]) {
      assert.deepEqual([...r.headers.keys()].filter((h) => h.startsWith('access-control')), []);
    }
  });

  it('500 without details; the log never has a key', async () => {
    const s = await setup([row(1)]);
    s.hub.ctx = { get dir(): never { throw new Error('secret detail'); } } as unknown as ViewContext;
    const r = await s.get('/v1/operator');
    assert.ok(!(await r.clone().text()).includes('secret detail'));
    await assertProblem(r, 500, 'internal_error');
    assert.equal(s.logged.length, 1);
    assert.ok(!s.logged.join().includes('bpk_'));
  });

  it('over a real connection: the host name holds, also with a whole address in the request line', async () => {
    const s = await setup([row(1)]);
    const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((r) => { server.once('listening', () => { r(); }); });
    const { port } = server.address() as AddressInfo;
    const raw = (target: string, host: string): Promise<string> => new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${text(1)}\r\nConnection: close\r\n\r\n`);
      });
      let out = '';
      socket.on('data', (d) => { out += d.toString(); }).on('end', () => { resolve(out); }).on('error', reject);
    });
    try {
      assert.match(await raw('/v1/operator', HOST), /^HTTP\/1\.1 200 [^]*"timezone":"Asia\/Tokyo"/);
      assert.match(await raw('/healthz', HOST), /^HTTP\/1\.1 404 /);
      assert.match(await raw('http://engine.example.org/healthz', HOST), /^HTTP\/1\.1 404 /);
      assert.match(await raw(`http://${HOST}/healthz`, 'engine.example.org'), /^HTTP\/1\.1 404 /);
      assert.match(await raw('/healthz', 'engine.example.org'), /^HTTP\/1\.1 200 /);
      assert.match(await raw('/api/v1/operator', 'engine.example.org'), /^HTTP\/1\.1 200 /);
      // A name in the address, and a body that never ends: 404 at once, nothing in the log.
      assert.match(await raw(`http://a@${HOST}/healthz`, HOST), /^HTTP\/1\.1 404 /);
      const first = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(`POST /v1/operator HTTP/1.1\r\nHost: ${HOST}\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n`);
        });
        socket.once('data', (d) => { resolve(d.toString()); socket.destroy(); }).on('error', reject);
        socket.setTimeout(3000, () => { socket.destroy(new Error('no answer before the end of the body')); });
      });
      assert.match(first, /^HTTP\/1\.1 404 /);
      assert.deepEqual(s.logged, []);
    } finally {
      const closed = new Promise<void>((r) => { server.close(() => { r(); }); });
      if ('closeAllConnections' in server) server.closeAllConnections();
      await closed;
    }
  });

  it('writing a notice: every way it is refused, with nothing asked of the database when the request alone says so (server#454)', async () => {
    let asked = 0;
    let next: Awaited<ReturnType<ApiNoticeStore['create']>> | Error = { status: 'not_found' };
    const say = (): Promise<never> => { asked++; return next instanceof Error ? Promise.reject(next) : Promise.resolve(next as never); };
    const s = await setup([row(1, { permissions: ['notices:draft'] }), row(2, { permissions: ['trips:read', 'notices:read'] }), row(3, { permissions: ['notices:publish'], planAllows: false })], {
      notices: { create: say, change: say, withdraw: say }, limits: { perKey: { perSecond: 1000, burst: 1000 }, total: { perSecond: 1000, burst: 1000 } },
    });
    const good = { target: { route: ROUTE }, category: 'delay', title: { ja: '遅れ' }, body: { ja: '約10分' } };
    const post = (body: unknown = good, headers: Record<string, string> = { 'Idempotency-Key': 'a1' }, key?: string): Promise<Response> =>
      s.get('/v1/notices', key, headers, 'POST', typeof body === 'string' ? body : JSON.stringify(body));
    for (const [method, path, at] of [['POST', '/v1/notices', '/notices'], ['PATCH', `/v1/notices/${ROUTE}`, '/notices/{id}'], ['POST', `/v1/notices/${ROUTE}/withdraw`, '/notices/{id}/withdraw']] as const) {
      await assertProblem(await s.get(path, text(2), {}, method, '{}'), 403, 'permission_required', at, method.toLowerCase());
      await assertProblem(await s.get(path, text(3), {}, method, '{}'), 403, 'plan_required', at, method.toLowerCase());
      await assertProblem(await s.get(path, text(9), {}, method, '{}'), 401, 'key_invalid', at, method.toLowerCase());
    }
    for (const headers of [{}, { 'Idempotency-Key': '' }, { 'Idempotency-Key': 'a b' }, { 'Idempotency-Key': 'x'.repeat(256) }]) {
      await assertProblem(await post(good, headers as Record<string, string>), 400, 'idempotency_key_required', '/notices', 'post');
    }
    for (const body of ['', '{', '\u0000']) await assertProblem(await post(body), 400, 'invalid_json', '/notices', 'post');
    await assertProblem(await post(' '.repeat(256 * 1024 + 1)), 413, 'body_too_large', '/notices', 'post');
    await assertProblem(await post({}), 400, 'invalid_notice', '/notices', 'post');
    await assertProblem(await s.get('/v1/notices/x', text(1), {}, 'PATCH', '{}'), 404, 'not_found', '/notices/{id}', 'patch');
    await assertProblem(await s.get('/v1/notices/x/withdraw', text(1), {}, 'POST'), 404, 'not_found', '/notices/{id}/withdraw', 'post');
    assert.equal(asked, 0);

    await assertProblem(await post(), 404, 'not_found', '/notices', 'post');
    next = { status: 'idempotency_key_reused' };
    await assertProblem(await post(), 422, 'idempotency_key_reused', '/notices', 'post');
    next = { status: 'invalid_end' };
    assert.equal((await (await post()).json() as { field: string }).field, 'endsAt');
    next = { status: 'notice_limit', retryAfter: 77 };
    const limited = await post();
    assert.equal(limited.headers.get('Retry-After'), '77');
    await assertProblem(limited, 429, 'notice_limit', '/notices', 'post');
    for (const status of ['notice_locked', 'notice_ended'] as const) {
      next = { status };
      await assertProblem(await s.get(`/v1/notices/${ROUTE}`, text(1), {}, 'PATCH', '{"endsAt":null}'), 409, status, '/notices/{id}', 'patch');
      await assertProblem(await s.get(`/v1/notices/${ROUTE}/withdraw`, text(1), {}, 'POST'), 409, status, '/notices/{id}/withdraw', 'post');
    }
    // The key was ended since the engine read it.
    next = { status: 'key_invalid' };
    await assertProblem(await post(), 401, 'key_invalid', '/notices', 'post');
    // Another try can help, or not; the text of a notice is in no log.
    next = Object.assign(new Error('canceling statement'), { code: '57014' });
    await assertProblem(await post(), 503, 'unavailable', '/notices', 'post');
    next = Object.assign(new Error('no such function'), { code: '42883' });
    await assertProblem(await post(), 500, 'internal_error', '/notices', 'post');
    assert.equal(s.logged.length, 2);
    assert.ok(!s.logged.join().includes('約10分'));
  });

  it('writing works while the live data is old, not while the keys are', async () => {
    const s = await setup([row(1, { permissions: ['notices:draft', 'notices:read'] })], { notices: { withdraw: () => Promise.resolve({ status: 'ok' }) } });
    s.hub.fresh = false;
    const r = await s.get(`/v1/notices/${ROUTE}/withdraw`, text(1), {}, 'POST');
    assert.equal(r.status, 204);
    await assertDescribed('/notices/{id}/withdraw', r, 'post');
    await assertProblem(await s.get('/v1/notices'), 503, 'unavailable', '/notices');
    s.tick(301_000);
    await assertProblem(await s.get(`/v1/notices/${ROUTE}/withdraw`, text(1), {}, 'POST'), 503, 'unavailable', '/notices/{id}/withdraw', 'post');
  });

  it('the OpenAPI file: its examples fit, everything in it is served, every error code was seen', async () => {
    assert.ok(checkExamples() >= 2);
    const s = await setup([row(1)]);
    for (const { path, method } of describedOperations) {
      const r = await s.get(`/v1${path}`, null, {}, method.toUpperCase());
      assert.equal(r.status, 401, `${method} ${path} needs a key`);
    }
    assert.deepEqual([...seenCodes].sort(), [...describedCodes].sort());
  });
});
