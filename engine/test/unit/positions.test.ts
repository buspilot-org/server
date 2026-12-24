/**
 * The OsmAnd endpoint (`/v1/positions`, server#41): parsing what the Traccar
 * Client SDK sends, the rate limiter, and the answers (accept, drop, rate
 * limit, deduplicate, late, too old, write failure).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import type { PositionLimits } from '../../src/http/positions.ts';
import { defaultPositionLimits } from '../../src/http/positions.ts';
import { RateLimiter } from '../../src/http/rate-limit.ts';
import { createLogger } from '../../src/log.ts';
import { osmandDeviceId, parseOsmAnd } from '../../src/osmand.ts';
import { OPERATOR, Scenario, VEHICLE } from '../replay/harness.ts';

/** A dedicated phone's fixed device ID, as the crew app makes them. */
const DEVICE = `bpv-${'0f'.repeat(16)}`;

const NOW = new Date('2026-11-23T22:21:00Z');
const FIX_S = Math.floor(new Date('2026-11-23T22:20:00Z').getTime() / 1000);

/** The SDK's form body (traccar-client-sdk v1.1.4, HttpUploader.kt). */
function sdkForm(over: Record<string, string | null> = {}): string {
  const fields: Record<string, string | null> = {
    id: DEVICE, lat: '34.69', lon: '135.19', timestamp: String(FIX_S), accuracy: '8.0', altitude: '12.0',
    speed: '5.4', bearing: '370.0', batt: '80', charge: 'false', ...over,
  };
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) if (v !== null) p.append(k, v);
  return p.toString();
}

describe('OsmAnd parsing', () => {
  it('parses the SDK form: seconds, knots to km/h, course normalised', () => {
    const params = new URLSearchParams(sdkForm());
    assert.equal(osmandDeviceId(params), DEVICE);
    const p = parseOsmAnd(DEVICE, params);
    assert.ok(p);
    assert.equal(p.fixTime.toISOString(), '2026-11-23T22:20:00.000Z');
    assert.equal(p.lat, 34.69);
    assert.equal(p.lon, 135.19);
    assert.ok(Math.abs(p.speedKmh - 5.4 * 1.852) < 1e-9);
    assert.equal(p.course, 10);
    assert.equal(p.accuracyM, 8);
    assert.equal(p.valid, true);
  });

  it('accepts other OsmAnd senders: deviceid, heading, millisecond and ISO timestamps, valid=false', () => {
    const ms = new URLSearchParams(`deviceid=abc&lat=1&lon=2&timestamp=${FIX_S * 1000}&heading=45`);
    assert.equal(osmandDeviceId(ms), 'abc');
    assert.equal(parseOsmAnd('abc', ms)?.fixTime.getTime(), FIX_S * 1000);
    assert.equal(parseOsmAnd('abc', ms)?.course, 45);
    const iso = new URLSearchParams('id=abc&lat=1&lon=2&timestamp=2026-11-23T22:20:00Z&valid=false');
    assert.equal(parseOsmAnd('abc', iso)?.fixTime.getTime(), FIX_S * 1000);
    assert.equal(parseOsmAnd('abc', iso)?.valid, false);
    assert.equal(parseOsmAnd('abc', new URLSearchParams('lat=1&lon=2&timestamp=1'))?.speedKmh, 0);
    // server#16: 0 (and 360) is what a device without a bearing sends: unknown.
    assert.equal(parseOsmAnd('abc', new URLSearchParams('lat=1&lon=2&timestamp=1&bearing=0'))?.course, null);
    assert.equal(parseOsmAnd('abc', new URLSearchParams('lat=1&lon=2&timestamp=1&bearing=0.0'))?.course, null);
    assert.equal(parseOsmAnd('abc', new URLSearchParams('lat=1&lon=2&timestamp=1&bearing=360'))?.course, null);
    assert.equal(parseOsmAnd('abc', new URLSearchParams('lat=1&lon=2&timestamp=1&bearing=0.5'))?.course, 0.5);
  });

  it('no usable fix: null, never an exception', () => {
    assert.equal(parseOsmAnd('x', new URLSearchParams(sdkForm({ lat: null }))), null, 'the SDK leaves lat/lon out without a fix');
    assert.equal(parseOsmAnd('x', new URLSearchParams(sdkForm({ lat: '91' }))), null);
    assert.equal(parseOsmAnd('x', new URLSearchParams(sdkForm({ lon: 'abc' }))), null);
    assert.equal(parseOsmAnd('x', new URLSearchParams(sdkForm({ timestamp: 'yesterday' }))), null);
    assert.equal(parseOsmAnd('x', new URLSearchParams(sdkForm({ timestamp: null }))), null);
    assert.equal(osmandDeviceId(new URLSearchParams('lat=1')), null);
    assert.equal(osmandDeviceId(new URLSearchParams(`id=${'x'.repeat(129)}`)), null);
  });
});

describe('rate limiter', () => {
  it('allows a burst, then the sustained rate, with Retry-After', () => {
    const r = new RateLimiter({ perSecond: 1, burst: 3 });
    assert.deepEqual([0, 0, 0].map(() => r.take('a', 0)), [0, 0, 0]);
    assert.equal(r.take('a', 0), 1);
    assert.equal(r.take('b', 0), 0, 'per key');
    assert.equal(r.take('a', 1000), 0, 'refilled');
    assert.equal(r.take('a', 1000), 1);
  });

  it('forgets idle keys and caps the number of keys', () => {
    const r = new RateLimiter({ perSecond: 1, burst: 2 }, { maxKeys: 3 });
    for (const k of ['a', 'b', 'c', 'd']) r.take(k, 0);
    assert.equal(r.size, 3);
    r.take('e', 120_000);
    assert.equal(r.size, 1, 'full buckets swept');
  });
});

describe('POST /v1/positions', () => {
  async function setup(limits: Partial<PositionLimits> = {}, opts: { ipHeader?: string } = {}): Promise<{
    s: Scenario; app: ReturnType<typeof createApp>; logs: string[];
  }> {
    const s = await Scenario.create({
      shape: [{ x: 0, y: 0 }, { x: 1000, y: 0 }],
      stops: [
        { sequence: 1, at: { x: 0, y: 0 }, arrivalOffsetS: 0, departureOffsetS: 0 },
        { sequence: 2, at: { x: 1000, y: 0 }, arrivalOffsetS: 300, departureOffsetS: 300 },
      ],
      trips: [{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }],
    });
    const v = s.store.rows.vehicles[0];
    assert.ok(v);
    v.deviceId = DEVICE;
    await s.reload();
    s.clock.set(NOW);
    const logs: string[] = [];
    const app = createApp({
      engine: s.engine, log: createLogger('debug', (l) => logs.push(l)),
      positionLimits: { ...defaultPositionLimits, ...limits }, clientIpHeader: opts.ipHeader ?? null,
      nowMs: () => s.clock.now().getTime(),
    });
    return { s, app, logs };
  }
  const post = (app: ReturnType<typeof createApp>, body: string, headers: Record<string, string> = {}): Promise<Response> =>
    Promise.resolve(app.request('/v1/positions', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body,
    }));

  it('accepts a known device and deduplicates a resent position by fix time', async () => {
    const { s, app } = await setup();
    const r1 = await post(app, sdkForm());
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { result: 'ok' });
    assert.equal(s.engine.metrics.positionsProcessed, 1);
    assert.ok(s.store.vehicleState.get('veh-1'));
    const r2 = await post(app, sdkForm({ speed: '0.0' }));
    assert.equal(r2.status, 200);
    assert.equal(s.engine.metrics.positionsDuplicate, 1);
    assert.equal(s.engine.metrics.positionsProcessed, 1);
  });

  it('a late position older than one already processed is a duplicate; later ones go on', async () => {
    const { s, app } = await setup();
    await post(app, sdkForm({ timestamp: String(FIX_S) }));
    await post(app, sdkForm({ timestamp: String(FIX_S - 10) }));
    assert.equal(s.engine.metrics.positionsDuplicate, 1);
    await post(app, sdkForm({ timestamp: String(FIX_S + 5) }));
    assert.equal(s.engine.metrics.positionsProcessed, 2);
  });

  it('also takes the query string (GET, other OsmAnd senders)', async () => {
    const { s, app } = await setup();
    const r = await app.request(`/v1/positions?${sdkForm()}`);
    assert.equal(r.status, 200);
    assert.equal(s.engine.metrics.positionsProcessed, 1);
  });

  it('drops unknown devices with the same 200 answer: nothing stored, nothing logged', async () => {
    const { s, app, logs } = await setup();
    const r = await post(app, sdkForm({ id: 'bpv-not-a-bus', lat: '35.123456', lon: '139.654321' }));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { result: 'ok' });
    assert.equal(s.store.persistCalls, 0);
    assert.equal(s.engine.metrics.positionsUnknownDevice, 1);
    const all = logs.join('\n');
    assert.ok(!all.includes('35.12') && !all.includes('139.65') && !all.includes('bpv-not-a-bus'));
  });

  it('a fixed device ID shorter than 16 characters is not taken here (guessable)', async () => {
    const { s, app } = await setup();
    const v = s.store.rows.vehicles[0];
    assert.ok(v);
    v.deviceId = 'bus-1';
    await s.reload();
    const r = await post(app, sdkForm({ id: 'bus-1' }));
    assert.equal(r.status, 200);
    assert.equal(s.engine.metrics.positionsUnknownDevice, 1);
    assert.equal(s.store.persistCalls, 0);
  });

  it('a known device without a usable fix, or with one older than 48 hours: 200, counted, nothing stored', async () => {
    const { s, app, logs } = await setup();
    assert.equal((await post(app, sdkForm({ lat: null, lon: null }))).status, 200);
    assert.equal((await post(app, sdkForm({ timestamp: String(FIX_S - 49 * 3600) }))).status, 200);
    assert.equal(s.engine.metrics.positionsInvalid, 2);
    assert.equal(s.store.persistCalls, 0);
    assert.ok(!logs.join('\n').includes('34.69'));
  });

  it('400 without a device ID', async () => {
    const { app } = await setup();
    assert.equal((await post(app, 'lat=1&lon=2')).status, 400);
  });

  it('429 above the rate per device, with Retry-After; other devices go on', async () => {
    const { s, app } = await setup({ perDevice: { perSecond: 1, burst: 2 } });
    assert.equal((await post(app, sdkForm({ timestamp: String(FIX_S) }))).status, 200);
    assert.equal((await post(app, sdkForm({ timestamp: String(FIX_S + 1) }))).status, 200);
    const r = await post(app, sdkForm({ timestamp: String(FIX_S + 2) }));
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '1');
    assert.equal(s.engine.metrics.positionsProcessed, 2);
    assert.equal((await post(app, sdkForm({ id: 'other-device-id-0000' }))).status, 200, 'another ID has its own bucket');
    s.clock.set(new Date(NOW.getTime() + 1000));
    assert.equal((await post(app, sdkForm({ timestamp: String(FIX_S + 2) }))).status, 200, 'the resent position is taken later');
  });

  it('429 above the rate per client IP, only with a trusted proxy header', async () => {
    const { app } = await setup({ perIp: { perSecond: 1, burst: 1 } }, { ipHeader: 'cf-connecting-ip' });
    assert.equal((await post(app, sdkForm(), { 'cf-connecting-ip': '203.0.113.5' })).status, 200);
    assert.equal((await post(app, sdkForm({ id: 'a' }), { 'cf-connecting-ip': '203.0.113.5' })).status, 429);
    assert.equal((await post(app, sdkForm({ id: 'b' }), { 'cf-connecting-ip': '203.0.113.6' })).status, 200);
    const { app: noHeader } = await setup({ perIp: { perSecond: 1, burst: 1 } });
    assert.equal((await post(noHeader, sdkForm({ id: 'a' }))).status, 200);
    assert.equal((await post(noHeader, sdkForm({ id: 'b' }))).status, 200, 'no per-IP limit without the header');
  });

  it('503 when the write fails, so the phone keeps the position and resends it', async () => {
    const { s, app } = await setup();
    s.store.failNext = 1;
    assert.equal((await post(app, sdkForm())).status, 503);
    assert.equal((await post(app, sdkForm())).status, 200);
    assert.equal(s.engine.metrics.positionsProcessed, 1);
  });

  it('the former Traccar route is gone', async () => {
    const { app } = await setup();
    const r = await app.request(`/v1/traccar/positions/${'a'.repeat(40)}`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 404);
  });

  it('takes a phone\'s positions of a shift that has ended (server#348)', async () => {
    const { s, app } = await setup();
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: true }));
    s.store.endedShiftRows.push({
      id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: DEVICE,
      startedAt: new Date(FIX_S * 1000 - 600_000), endedAt: new Date(FIX_S * 1000 + 30_000),
    });
    await s.engine.reloadShifts();
    assert.equal((await post(app, sdkForm())).status, 200);
    assert.equal(s.engine.metrics.positionsLateShift, 1);
    assert.equal(s.engine.metrics.positionsProcessed, 1);
  });
});
