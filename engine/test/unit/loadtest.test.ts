import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { assertTargets, hostOf, redact, TargetError } from '../../loadtest/guard.ts';
import { isFailure, Metrics, percentile, table } from '../../loadtest/metrics.ts';
import { riderId, tokyoDate } from '../../loadtest/riders.ts';
import { checkSize, operatorCount, REMOVE_SQL, seedSql } from '../../loadtest/seed.ts';
import { RiderTokens } from '../../loadtest/tokens.ts';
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
    assert.throws(() => { checkSize({ ...size, vehicles: 0 }); }, /--vehicles/);
    assert.throws(() => { checkSize({ ...size, riders: 1.5 }); }, /--riders/);
  });
});
