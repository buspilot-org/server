/** The public API inside the whole app (server#452): on its host name none of the engine's own addresses answer. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { ApiKeys } from '../../src/api/keys.ts';
import { ApiNotices } from '../../src/api/notices.ts';
import { systemClock } from '../../src/core/engine.ts';
import { createApp } from '../../src/http/app.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { defaultStreamLimits, StreamRegistry } from '../../src/live/streams.ts';
import { silentLogger } from '../../src/log.ts';
import { noNotices } from '../notices.ts';
import { Scenario } from '../replay/harness.ts';

const API = 'https://api.example.org';
const OWN = 'https://engine.example.org';
const KEY = `bpk_00000001_${'1'.repeat(48)}`;
const INTERNAL = ['/healthz', '/v1/positions', '/v1/live/routes', '/v1/live/token', '/v1/public/areas', '/v1/public/scans', '/v1/staff/operators/x/status'];

async function setup(on: boolean): Promise<ReturnType<typeof createApp>> {
  const s = await Scenario.create({
    shape: [{ x: 0, y: 0 }, { x: 1000, y: 0 }],
    stops: [{ sequence: 1, at: { x: 0, y: 0 }, arrivalOffsetS: 0, departureOffsetS: 0 }, { sequence: 2, at: { x: 1000, y: 0 }, arrivalOffsetS: 300, departureOffsetS: 300 }],
    trips: [{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }],
  });
  // Never loaded: a key that works gets 503, one that doesn't 401.
  const hub = new LiveHub({
    store: { loadLiveSnapshot: () => Promise.reject(new Error('not used')), loadLiveInstances: () => Promise.resolve([]), listenLiveChanges: () => Promise.resolve(() => Promise.resolve()) },
    clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60,
  });
  const keys = new ApiKeys({
    store: {
      apiKeysInUse: () => Promise.resolve([{
        id: 'key-1', operatorId: 'op', hash: createHash('sha256').update(KEY).digest('hex'),
        permissions: ['trips:read'], allRoutes: true, routeIds: [], expiresAt: null, planAllows: true,
      }]),
      apiNames: () => Promise.resolve({ vehicles: new Map(), gtfsRoutes: new Map() }),
      addApiKeyRequests: () => Promise.resolve(),
      listenApiKeys: () => Promise.resolve(() => Promise.resolve()),
    },
    log: silentLogger, now: () => systemClock.now(), maxAgeS: 300,
  });
  await keys.refresh();
  const nowMs = Date.now();
  return createApp({
    engine: s.engine, log: silentLogger, clientIpHeader: 'cf-connecting-ip', nowMs: () => nowMs,
    live: { hub, verifier: null, streams: new StreamRegistry(defaultStreamLimits), log: silentLogger },
    publicApi: { host: 'api.example.org', ...(on ? { keys, notices: new ApiNotices({ store: noNotices }) } : {}) },
  });
}

describe('public API in the whole app (server#452)', () => {
  for (const on of [true, false]) {
    it(`its host name shows none of the engine's own addresses, API ${on ? 'on' : 'off'}`, async () => {
      const app = await setup(on);
      for (const path of INTERNAL) {
        for (const method of ['GET', 'POST', 'OPTIONS']) {
          const r = await app.request(`${API}${path}`, { method });
          assert.deepEqual([r.status, r.headers.get('Content-Type')], [404, 'application/problem+json'], `${method} ${path}`);
          assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
        }
      }
      assert.equal((await app.request(`${API}/v1/operator`)).status, on ? 401 : 404);
      const health = await app.request(`${OWN}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual((await health.json() as { publicApi: unknown }).publicApi, on ? { loaded: true, fresh: true, listening: true } : null);
    });
  }

  it('uses the client address header of the engine for wrong keys, and the live data for right ones', async () => {
    const app = await setup(true);
    const ask = async (ip: string, key: string): Promise<number> =>
      (await app.request(`${API}/v1/operator`, { headers: { 'CF-Connecting-IP': ip, Authorization: `Bearer ${key}` } })).status;
    for (let i = 0; i < 20; i++) assert.equal(await ask('192.0.2.1', 'wrong'), 401);
    assert.equal(await ask('192.0.2.1', 'wrong'), 429);
    assert.equal(await ask('192.0.2.2', 'wrong'), 401);
    assert.equal(await ask('192.0.2.1', KEY), 503);
  });
});
