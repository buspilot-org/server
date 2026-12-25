/** The client of the operator's own Valhalla (server#124): it may fail in any way, and nobody waits for it. */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { RoutingClient, type RoutingLimits } from '../../src/routing/client.ts';
import { decodePolyline6, readRoute } from '../../src/routing/valhalla.ts';
import { silentLogger, type Logger } from '../../src/log.ts';
import { answer, KM } from '../valhalla.ts';

const A = { lon: 135, lat: 34.7 };
const B = { lon: 135 + 10 * KM, lat: 34.7 };
const line = [A, { lon: 135 + 5 * KM, lat: 34.7 }, B];
const good = answer(line, [{ to: 1, time: 600 }, { to: 2, time: 300, highway: true }]);

let server: Server | null = null;
let client: RoutingClient | null = null;
afterEach(() => {
  client?.stop();
  server?.closeAllConnections();
  server?.close();
});

type Handler = (body: string, res: ServerResponse, req: IncomingMessage) => void;
const up = { status: 200, tileset: 1 };
async function start(onRoute: Handler, limits: Partial<RoutingLimits> = {}, log: Logger = silentLogger): Promise<RoutingClient> {
  Object.assign(up, { status: 200, tileset: 1 });
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      if (req.url === '/status') res.writeHead(up.status).end(JSON.stringify({ tileset_last_modified: up.tileset }));
      else onRoute(body, res, req);
    });
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  client = new RoutingClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, log, limits: { timeoutMs: 2000, probeUpMs: 60_000, probeDownMs: 60_000, ...limits } });
  client.start();
  await until(() => client?.state.answering !== null);
  return client;
}
async function until(f: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(f(), 'did not happen');
}

describe('routing client', () => {
  it('asks with POST, coordinates only in the body, and reads times and tolls', async () => {
    const seen: { url: string | undefined; method: string | undefined; body: { locations: unknown; costing_options: { auto: Record<string, unknown> } } }[] = [];
    const c = await start((body, res, req) => {
      seen.push({ url: req.url, method: req.method, body: JSON.parse(body) as (typeof seen)[0]['body'] });
      res.end(good);
    });
    const r = await c.route(A, B, { avoidTolls: false });
    await c.route(A, B, { avoidTolls: true });
    assert.ok(r.kind === 'route');
    assert.deepEqual([r.route.emptyS, r.route.expresswayS, r.route.hasToll], [[0, 600, 900], [0, 0, 300], false]);
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.body.costing_options.auto.use_tolls]), [['POST', '/route', undefined], ['POST', '/route', 0]]);
    assert.deepEqual(seen[0]?.body.locations, [{ lon: 135, lat: 34.7 }, { lon: Math.round(B.lon * 1e5) / 1e5, lat: 34.7 }]);
  });

  it('pauses after failures in a row, asks nothing meanwhile, and goes on once it answers', async () => {
    let asked = 0;
    let broken = true;
    const c = await start((_b, res) => {
      asked++;
      res.writeHead(broken ? 500 : 200).end(broken ? '{}' : good);
    }, { probeDownMs: 30 });
    up.status = 503;
    for (const kind of ['failed', 'failed', 'failed', 'notAsked', 'notAsked']) assert.equal((await c.route(A, B, { avoidTolls: false })).kind, kind);
    assert.deepEqual([asked, c.state.answering, c.state.failures, c.state.notAsked], [3, false, 3, 2]);
    broken = false;
    up.status = 200;
    await until(() => c.state.answering === true);
    assert.equal((await c.route(A, B, { avoidTolls: false })).kind, 'route');
  });

  it('a request right after the start waits for the first look, and is answered', async () => {
    const c = await start((_b, res) => { res.end(good); });
    const other = new RoutingClient({ url: `http://127.0.0.1:${(server?.address() as AddressInfo).port}`, log: silentLogger });
    other.start();
    assert.equal((await other.route(A, B, { avoidTolls: false })).kind, 'route');
    other.stop();
    const never = new RoutingClient({ url: 'http://127.0.0.1:1', log: silentLogger });
    const waiting = never.route(A, B, { avoidTolls: false });
    never.stop();
    assert.equal((await waiting).kind, 'notAsked', 'the stop ends the wait');
    c.stop();
  });

  it('logs a change once, also when only /status answers', async () => {
    const lines: string[] = [];
    const add = (m: string): void => { lines.push(m); };
    let broken = true;
    const c = await start((_b, res) => { res.writeHead(broken ? 500 : 200).end(broken ? '{}' : good); }, { probeDownMs: 10 }, { debug: add, info: add, warn: add, error: add });
    for (let k = 0; k < 4; k++) {
      await until(() => c.state.answering === true);
      for (let i = 0; i < 3; i++) await c.route(A, B, { avoidTolls: false });
    }
    broken = false;
    await until(() => c.state.answering === true);
    await c.route(A, B, { avoidTolls: false });
    assert.deepEqual(lines.map((l) => l.includes('not')), [false, true, false]);
  });

  it('gives up on a slow answer, a slow body and a huge one', async () => {
    const handlers: Handler[] = [
      () => undefined,
      (_b, res) => { res.write('{'); },
      (_b, res) => { res.end(JSON.stringify('x'.repeat(5000))); },
    ];
    for (const h of handlers) {
      const c = await start(h, { maxBytes: 4000, timeoutMs: 200 });
      const before = Date.now();
      assert.equal((await c.route(A, B, { avoidTolls: false })).kind, 'failed');
      assert.ok(Date.now() - before < 1500);
      c.stop();
      server?.closeAllConnections();
      server?.close();
    }
  });

  it('follows no redirect: a position never goes to another place', async () => {
    let elsewhere = 0;
    const other = createServer((_q, res) => { elsewhere++; res.end(good); });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const c = await start((_b, res) => { res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/route` }).end(); });
    assert.equal((await c.route(A, B, { avoidTolls: false })).kind, 'failed');
    other.close();
    assert.equal(elsewhere, 0);
  });

  it('limits parallel and waiting requests', async () => {
    const open: ServerResponse[] = [];
    let most = 0;
    const c = await start((_b, res) => {
      open.push(res);
      most = Math.max(most, open.length);
      setTimeout(() => { open.splice(open.indexOf(res), 1); res.end(good); }, 10);
    }, { maxParallel: 2, maxWaiting: 3 });
    const kinds = (await Promise.all(Array.from({ length: 8 }, () => c.route(A, B, { avoidTolls: false })))).map((r) => r.kind);
    assert.equal(most, 2);
    assert.deepEqual(kinds, ['route', 'route', 'route', 'route', 'route', 'notAsked', 'notAsked', 'notAsked']);
  });

  it('a service without tiles, or not there at all, is down; no log line holds a coordinate', async () => {
    const lines: string[] = [];
    const add = (...a: unknown[]): void => { lines.push(JSON.stringify(a)); };
    const log: Logger = { debug: add, info: add, warn: add, error: add };
    up.tileset = 0;
    const c = await start((_b, res) => { res.writeHead(400).end('{"error":"No path from 34.7,135"}'); }, {}, log);
    assert.equal((await c.route(A, B, { avoidTolls: false })).kind, 'none', 'no route is an answer');
    c.stop();
    const gone = new RoutingClient({ url: 'http://127.0.0.1:1', log });
    gone.start();
    assert.equal((await gone.route(A, B, { avoidTolls: false })).kind, 'notAsked', 'known once the first look has ended');
    assert.equal(gone.state.answering, false);
    gone.stop();
    assert.ok(lines.length > 0 && !lines.some((l) => /34\.7|135/.test(l)), lines.join('\n'));
  });
});

describe('reading a route', () => {
  const read = (body: string) => readRoute(JSON.parse(body), A, B);
  it('takes no nonsense', () => {
    assert.ok(read(good));
    assert.equal(read(good.replace(/"maneuvers":\[.*?\]/, '"maneuvers":[null]')), null, 'an empty part');
    const bad = {
      'too fast': answer(line, [{ to: 2, time: 100 }]),
      'too slow': answer(line, [{ to: 2, time: 30_000 }]),
      'no time at all': answer(line, [{ to: 2, time: 1e300 }]),
      'too many points': answer(Array.from({ length: 30_001 }, (_, i) => (i ? B : A)), [{ to: 30_000, time: 900 }]),
      'no time': answer(line, [{ to: 2, time: 0 }]),
      'negative time': answer(line, [{ to: 1, time: -5 }, { to: 2, time: 900 }]),
      'a gap in the parts': answer(line, [{ to: 1, time: 600 }]),
      'a ferry': answer(line, [{ to: 2, time: 900 }], { has_ferry: true }),
      'ends elsewhere': answer([A, { lon: 135 + 5 * KM, lat: 34.7 }], [{ to: 1, time: 900 }]),
      'a wild detour': answer([A, { lon: 136.5, lat: 34.7 }, B], [{ to: 2, time: 90_000 }]),
      'one point': answer([A], [{ to: 0, time: 0 }]),
      'broken line': good.replace(/"shape":"[^"]+"/, '"shape":"\\u0001"'),
    };
    for (const [why, body] of Object.entries(bad)) assert.equal(read(body), null, why);
    for (const body of ['null', '[]', '{}', '{"trip":{}}', '{"trip":{"legs":[{}]}}', '{"trip":{"legs":[null]}}', '{"trip":{"legs":[{"shape":"??","maneuvers":[null]}]}}']) assert.equal(read(body), null, body);
  });

  it('adds the way from the end of the line to a stop beside the road', () => {
    const near = { lon: 135 + 9.8 * KM, lat: 34.7 };
    const r = readRoute(JSON.parse(answer([A, near], [{ to: 1, time: 900 }])), A, B);
    assert.equal(r?.points.length, 3);
    assert.ok(Math.abs((r.emptyS[2] ?? 0) - 940) < 2, String(r.emptyS));
  });

  it('reads the line', () => {
    assert.deepEqual(decodePolyline6('??'), [{ lon: 0, lat: 0 }]);
    assert.equal(decodePolyline6('_'), null);
  });
});
