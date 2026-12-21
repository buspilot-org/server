import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { buildPath } from '../../tools/demo-drive.ts';
import { assertHosts, assertTargets, hostOf, redact, TargetError } from '../../loadtest/guard.ts';
import { isFailure, Metrics, percentile, table } from '../../loadtest/metrics.ts';
import { isResubscribe, parseChannelTokens } from '../../loadtest/channels.ts';
import { parseSse, riderId, serviceDaysRange, streamTopics, tokyoDate, viewRoutes } from '../../loadtest/riders.ts';
import { checkSize, operatorCount, REMOVE_SQL, seedSql, smallestOperatorRoutes } from '../../loadtest/seed.ts';
import { RiderTokens } from '../../loadtest/tokens.ts';
import { sleep, Slots } from '../../loadtest/util.ts';
import { busNow, retryAfterS } from '../../loadtest/vehicles.ts';
import { TokenVerifier } from '../../src/live/auth.ts';

describe('load test target guard', () => {
  it('lets local URLs through', () => {
    const urls = {
      db: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
      api: 'http://localhost:54321',
      engine: 'http://[::1]:8080',
    };
    assert.deepEqual(assertTargets(urls), urls);
  });

  it('refuses any other host, without printing the password', () => {
    assert.throws(
      () => assertTargets({ '--db': 'postgresql://postgres:secret@db.example.supabase.co:5432/postgres' }),
      (e: unknown) => e instanceof TargetError && e.message.includes('db.example.supabase.co') && !e.message.includes('secret'),
    );
    assert.throws(() => assertTargets({ '--engine': 'https://engine.example.org' }), TargetError);
    // A local-looking name that is not this computer.
    assert.throws(() => assertTargets({ '--engine': 'http://127.0.0.1.example.org' }), TargetError);
  });

  it('lets a host through that is named on the command line', () => {
    assert.doesNotThrow(() => assertTargets({ '--engine': 'http://loadtest-box:8080' }, ['loadtest-box']));
    assert.throws(() => assertTargets({ '--engine': 'http://other-box:8080' }, ['loadtest-box']), TargetError);
  });

  it('refuses URLs the database client reads differently', () => {
    // postgres.js connects to the query's host, and past a '#' to the last '@'.
    assert.throws(() => assertTargets({ '--db': 'postgres://u:p@127.0.0.1:5432/postgres?host=db.example.supabase.co' }), TargetError);
    assert.throws(() => assertTargets({ '--db': 'postgres://u:p@127.0.0.1:5432/postgres?hostaddr=192.0.2.1' }), TargetError);
    assert.throws(() => assertTargets({ '--db': 'postgres://u@127.0.0.1#@evil.example/db' }), TargetError);
  });

  it('checks the hosts the database client will connect to', () => {
    // No connection: postgres.js connects at the first query.
    const local = postgres('postgres://u:p@127.0.0.1:5432/db');
    assert.doesNotThrow(() => { assertHosts('--db', local.options.host); });
    assert.throws(() => { assertHosts('--db', ['127.0.0.1', 'db.example.org']); }, TargetError);
    assert.throws(() => { assertHosts('--db', ['/var/run/postgresql']); }, TargetError);
    assert.throws(() => { assertHosts('--db', []); }, TargetError);
  });

  it('parses hosts and redacts credentials', () => {
    assert.equal(hostOf('http://[::1]:1'), '::1');
    assert.equal(hostOf('postgres://u:p@LocalHost/db'), 'localhost');
    assert.throws(() => hostOf('not a url'), TargetError);
    assert.equal(redact('postgresql://u:p@127.0.0.1:5432/db'), 'postgresql://127.0.0.1:5432/db');
  });
});

describe('load test metrics', () => {
  it('computes percentiles and counts failures per window and in total', () => {
    let now = 0;
    const m = new Metrics(() => now);
    for (let i = 1; i <= 100; i++) m.record('a', 200, i);
    m.record('a', 503, 500);
    m.record('a', 'error', 1000);
    m.record('a', 404, 1);
    m.record('a', 304, 1);
    now = 10_000;
    const [w] = m.window();
    assert.equal(w?.count, 104);
    assert.equal(w.failed, 2);
    assert.equal(w.p50, 50);
    assert.equal(w.max, 1000);
    assert.equal(w.perSecond, 10.4);
    assert.deepEqual(w.statuses, { 200: 100, 503: 1, error: 1, 404: 1, 304: 1 });
    m.record('a', 200, 5);
    now = 20_000;
    const [w2] = m.window();
    assert.equal(w2?.count, 1);
    const [t] = m.total();
    assert.equal(t?.count, 105);
    assert.match(table(m.total()), /^endpoint +count/);
  });

  it('does not count requests cut off by the end of the run', async () => {
    const m = new Metrics();
    const stop = new AbortController();
    stop.abort();
    assert.equal(await m.time('a', () => Promise.reject(new Error('aborted')), stop.signal), null);
    assert.equal(m.total().length, 0);
    await m.time('a', () => Promise.reject(new Error('refused')));
    assert.equal(m.total()[0]?.failed, 1);
  });

  it('knows which statuses failed', () => {
    assert.equal(isFailure('200'), false);
    assert.equal(isFailure('304'), false);
    assert.equal(isFailure('404'), false);
    assert.equal(isFailure('429'), true);
    assert.equal(isFailure('504'), true);
    assert.equal(isFailure('error'), true);
    assert.equal(percentile([], 50), 0);
  });
});

describe('load test buses', () => {
  const path = buildPath([[135, 34.7], [135.01, 34.7]]);
  const stops = [{ arrival: 0, departure: 20, dist: 0 }, { arrival: 600, departure: 600, dist: 900 }];
  const trip = (id: string, start: number) => ({ instanceId: id, deviceId: 'd', vehicleName: 'Bus', start, stops, path });
  const trips = [trip('a', 10_000), trip('b', 10_720)];

  it('waits at the first stop before a trip and drives it', () => {
    assert.equal(busNow(trips, 9_000)?.moving, false);
    assert.deepEqual([busNow(trips, 9_800)?.trip.instanceId, busNow(trips, 9_800)?.dist, busNow(trips, 9_800)?.moving], ['a', 0, true]);
    assert.equal(busNow(trips, 10_310)?.dist, 450);
  });

  it('goes to the next first stop once the last stop is reached', () => {
    assert.deepEqual([busNow(trips, 10_600)?.trip.instanceId, busNow(trips, 10_600)?.dist], ['a', 900]);
    assert.deepEqual([busNow(trips, 10_601)?.trip.instanceId, busNow(trips, 10_601)?.dist], ['b', 0]);
    assert.deepEqual([busNow(trips, 10_740)?.trip.instanceId, busNow(trips, 10_740)?.dist], ['b', 0]);
  });

  it('stays at the last stop a while after the day\'s last trip', () => {
    assert.equal(busNow(trips, 11_320 + 120)?.trip.instanceId, 'b');
    assert.equal(busNow(trips, 11_320 + 121), null);
  });

  it('waits at least a second after 429', () => {
    assert.equal(retryAfterS('5'), 5);
    assert.equal(retryAfterS('soon'), 1);
    assert.equal(retryAfterS(null), 1);
    assert.equal(retryAfterS('0'), 1);
  });

  it('sleeps without leaving a listener on the run\'s signal', async () => {
    const stop = new AbortController();
    let added = 0;
    let removed = 0;
    const add = stop.signal.addEventListener.bind(stop.signal);
    const remove = stop.signal.removeEventListener.bind(stop.signal);
    stop.signal.addEventListener = ((...a: Parameters<typeof add>) => { added++; add(...a); });
    stop.signal.removeEventListener = ((...a: Parameters<typeof remove>) => { removed++; remove(...a); });
    await sleep(1, stop.signal);
    assert.equal(added, 1);
    assert.equal(removed, 1);
  });
});

describe('load test rider tokens', () => {
  it('signs tokens the engine accepts', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const kid = randomUUID();
    const url = 'http://127.0.0.1:54321';
    const tokens = new RiderTokens({ ...privateKey.export({ format: 'jwk' }), kid, alg: 'ES256' }, url);
    const verifier = new TokenVerifier({
      supabaseUrl: url,
      fetcher: () => Promise.resolve({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' }] }),
    });
    const sub = riderId(1);
    const claims = await verifier.verify(tokens.token(sub).token);
    assert.equal(claims.sub, sub);
    assert.equal(claims.isAnonymous, true);
  });

  it('refuses a key that cannot sign', () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    assert.throws(() => new RiderTokens({ ...publicKey.export({ format: 'jwk' }), kid: 'k' }, 'http://127.0.0.1:1'), /private EC P-256/);
  });
});

describe('load test seed', () => {
  it('gives the riders the IDs the seed writes', () => {
    // md5('lt:rider:1')::uuid in Postgres.
    assert.equal(riderId(1), '3692ee0b-a801-c801-42d1-3da1074d6683');
  });

  it('builds the stream topics as the app does', () => {
    const routes = Array.from({ length: 22 }, (_, i) => `R${i}`);
    const topics = streamTopics(routes, ['B', 'A'], new Set(['route:r1']));
    assert.equal(topics[0], 'me');
    assert.equal(topics.filter((t) => t.startsWith('route:')).length, 20);
    assert.equal(topics[1], 'route:r0');
    assert.equal(topics[2], 'route:r2');
    assert.deepEqual(topics.slice(-2), ['operator:a', 'operator:b']);
  });

  it('parses stream events and keeps the rest', () => {
    const text = ': ping\n\nretry: 5000\n\nevent: operator\ndata: {"v":1,"topic":"operator:a","versions":{"posts":2}}\n\nevent: me\ndata: {"v":1,';
    const { events, retryMs, rest } = parseSse(text);
    assert.equal(retryMs, 5000);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.name, 'operator');
    assert.deepEqual(events[0].data, { v: 1, topic: 'operator:a', versions: { posts: 2 } });
    assert.equal(rest, 'event: me\ndata: {"v":1,');
  });

  it('asks for the service days the database allows (400 days at most)', () => {
    assert.deepEqual(serviceDaysRange(new Date('2026-12-16T03:00:00Z')), { from: '2026-12-01', to: '2028-01-04' });
    // 15:30 UTC on 31 Dec is already January in Japan.
    assert.equal(serviceDaysRange(new Date('2026-12-31T15:30:00Z')).from, '2027-01-01');
  });

  it('uses the service day in Japan', () => {
    assert.equal(tokyoDate(new Date('2026-12-06T15:30:00Z')), '2026-12-07');
    assert.equal(tokyoDate(new Date('2026-12-06T15:30:00Z'), 1), '2026-12-06');
  });

  it('checks the size and writes one script', () => {
    const size = { vehicles: 20, riders: 2000, follows: 5, routesPerOperator: 5 };
    assert.equal(operatorCount(size), 4);
    assert.equal(operatorCount({ ...size, vehicles: 21 }), 5);
    const sql = seedSql(size);
    assert.ok(sql.startsWith(`\n${REMOVE_SQL}`));
    assert.match(sql, /generate_series\(1, 2000\) d/);
    assert.throws(() => { checkSize({ ...size, follows: 61 }); }, /--follows/);
    // The last operator has 2 routes: 24 different stops.
    assert.equal(smallestOperatorRoutes({ ...size, vehicles: 7 }), 2);
    assert.doesNotThrow(() => { checkSize({ ...size, vehicles: 7, follows: 24 }); });
    assert.throws(() => { checkSize({ ...size, vehicles: 7, follows: 25 }); }, /--follows/);
    assert.throws(() => { checkSize({ ...size, vehicles: 0 }); }, /--vehicles/);
    assert.throws(() => { checkSize({ ...size, riders: 1.5 }); }, /--riders/);
  });
});

describe('loadtest Slots', () => {
  it('keeps at most `size` requests in flight and runs the rest in order', async () => {
    const slots = new Slots(2);
    const stop = new AbortController();
    let inFlight = 0;
    let most = 0;
    const order: number[] = [];
    const job = (n: number) => slots.run(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await sleep(5, stop.signal);
      order.push(n);
      inFlight--;
      return n;
    }, stop.signal);
    const p = [1, 2, 3, 4, 5].map(job);
    assert.equal(slots.waiting, 3);
    assert.deepEqual(await Promise.all(p), [1, 2, 3, 4, 5]);
    assert.equal(most, 2);
    assert.deepEqual(order, [1, 2, 3, 4, 5]);
    assert.ok(slots.takeMaxWait() > 0);
    assert.equal(slots.takeMaxWait(), 0);
  });

  it('gives null to a waiting request when the run stops, and frees its place', async () => {
    const slots = new Slots(1);
    const stop = new AbortController();
    const first = slots.run(() => sleep(20, new AbortController().signal).then(() => 'first'), stop.signal);
    const second = slots.run(() => Promise.resolve('second'), stop.signal);
    stop.abort();
    assert.equal(await second, null);
    assert.equal(slots.waiting, 0);
    assert.equal(await first, 'first');
    assert.equal(await slots.run(() => Promise.resolve('again'), new AbortController().signal), 'again');
  });

  it('frees the slot when the request throws', async () => {
    const slots = new Slots(1);
    const signal = new AbortController().signal;
    await assert.rejects(slots.run(() => Promise.reject(new Error('boom')), signal));
    assert.equal(await slots.run(() => Promise.resolve(1), signal), 1);
  });
});

describe('load test route channels', () => {
  it('reads the token answer and refuses other shapes and non-WebSocket URLs', () => {
    const ok = {
      url: 'ws://127.0.0.1:18000/connection/websocket', connection: 'c', expiresAt: '2026-12-21T10:00:00Z',
      routes: { r1: { channel: 'route:r1_x', token: 't1' }, r2: { channel: 7 } },
    };
    assert.deepEqual(parseChannelTokens(ok)?.routes, { r1: { channel: 'route:r1_x', token: 't1' } });
    assert.equal(parseChannelTokens({ ...ok, url: 'http://127.0.0.1/x' }), null);
    assert.equal(parseChannelTokens({ ...ok, connection: 1 }), null);
    assert.equal(parseChannelTokens(null), null);
  });

  it('recognises the resubscribe publication as JSON bytes', () => {
    assert.equal(isResubscribe(new TextEncoder().encode('{"v":1,"resubscribe":true}')), true);
    assert.equal(isResubscribe(new TextEncoder().encode('{"v":1,"trips":[]}')), false);
    assert.equal(isResubscribe(new TextEncoder().encode('not json')), false);
    assert.equal(isResubscribe({ resubscribe: true }), true);
  });

  it('drops route topics from the stream while channels carry them', () => {
    const routes = Array.from({ length: 25 }, (_, i) => `R${String(i)}`);
    assert.deepEqual(viewRoutes(routes, new Set(['route:r0'])).slice(0, 2), ['R1', 'R2']);
    assert.equal(viewRoutes(routes).length, 20);
    assert.deepEqual(streamTopics(routes, ['B', 'A'], new Set(), false), ['me', 'operator:a', 'operator:b']);
    assert.equal(streamTopics(routes, ['A']).filter((t) => t.startsWith('route:')).length, 20);
  });
});
