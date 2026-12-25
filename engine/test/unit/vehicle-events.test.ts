/** `POST /v1/vehicle-events` (server#35): who may send, what is taken, and the answers. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { MAX_EVENTS, healthEvents, registerVehicleEventRoutes } from '../../src/http/vehicle-events.ts';
import type { VehicleEventDeps } from '../../src/http/vehicle-events.ts';
import type { Logger } from '../../src/log.ts';
import type { PhoneHealthEvent } from '../../src/store/store.ts';
import { TokenSigner } from '../replay/live.ts';

const DRIVER = '0f000000-0000-4000-8000-000000000001';
const DEVICE = 'bpv-0123456789abcdef0123456789abcdef';
const NOW = Date.parse('2026-12-25T10:31:00Z');
const ID = '3b241101-e2bb-4255-8caf-4136c566a962';

// As Crew sends it (vehicle-app test/events/vehicle_event_test.dart).
const health = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ID, type: 'device_health', time: '2026-12-25T10:30:01Z',
  battery: { level: 18, charging: false, source: 'none', temperatureC: 31.5, health: 'good' }, warnings: ['batteryHot'], ...over,
});
const tag = { id: ID, type: 'tag_seen', time: '2026-12-25T10:30:01Z', tag: { id: 'ibeacon:secret:1:2', rssi: -60 } };

function setup(over: Partial<VehicleEventDeps> = {}) {
  const signer = new TokenSigner();
  const kept: { user: string; device: string; events: readonly PhoneHealthEvent[] }[] = [];
  const logged: string[] = [];
  const write = (msg: string, fields?: unknown): void => { logged.push(`${msg} ${JSON.stringify(fields)}`); };
  const log = { debug: write, info: write, warn: write, error: write } as unknown as Logger;
  const app = new Hono();
  registerVehicleEventRoutes(app, {
    store: { keepPhoneHealth: (user, device, events) => { kept.push({ user, device, events }); return Promise.resolve(events.length); } },
    verifier: signer.verifier(), log, nowMs: () => NOW, ...over,
  });
  const token = signer.token(DRIVER, { is_anonymous: false });
  const post = async (body: unknown, auth: string | null = `Bearer ${token}`): Promise<Response> => app.request('/v1/vehicle-events', {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...(auth === null ? {} : { Authorization: auth }) },
  });
  return { signer, kept, logged, post };
}

describe('POST /v1/vehicle-events', () => {
  it('keeps a health event for the signed-in user and the device', async () => {
    const t = setup();
    const r = await t.post({ deviceId: DEVICE, events: [health()] });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await r.json(), { result: 'ok', received: 1 });
    assert.deepEqual(t.kept, [{ user: DRIVER, device: DEVICE, events: [{
      id: ID, at: new Date('2026-12-25T10:30:01Z'),
      payload: { battery: { level: 18, charging: false, source: 'none', temperatureC: 31.5, health: 'good' }, warnings: ['batteryHot'] },
    }] }]);
  });

  it('ignores tag events: not stored, not logged, and the phone is told it is done', async () => {
    const t = setup();
    const only = await t.post({ deviceId: DEVICE, events: [tag, { ...tag, type: 'tag_gone' }, { ...tag, type: 'tags_on_board', tags: ['x'] }] });
    assert.deepEqual([only.status, await only.json()], [200, { result: 'ok', received: 3 }]);
    assert.equal(t.kept.length, 0);
    await t.post({ deviceId: DEVICE, events: [tag, health()] });
    assert.equal(t.kept[0]?.events.length, 1);
    assert.equal(JSON.stringify(t.kept).includes('ibeacon'), false);
    assert.deepEqual(t.logged, []);
  });

  it('keeps only the known fields, and leaves out a broken event without refusing the others', () => {
    const extra = health({ tag: { id: 'x' }, driver: 'name', battery: { charging: true, source: 'solar', health: 'fine', serial: '123' }, warnings: [] });
    assert.deepEqual(healthEvents([extra], NOW).map((e) => e.payload), [{ battery: { charging: true, source: 'unknown', health: 'unknown' }, warnings: [] }]);
    const broken = [
      null, 'x', {}, health({ id: 'no-uuid' }), health({ time: 'yesterday' }), health({ time: '2026-12-25 10:30' }),
      health({ battery: { level: 101, charging: true } }), health({ battery: { level: 5 } }), health({ warnings: ['Kenji is late'] }), health({ warnings: Array(11).fill('a') }),
    ];
    assert.equal(healthEvents([...broken, health()], NOW).length, 1);
  });

  it('leaves out times that belong to no shift, so none can block the phone\'s queue', async () => {
    const t = setup();
    const times = ['0000-01-01T00:00:00Z', '0000-01-01T00:00:00+14:00', '9999-12-31T23:59:59-14:00', '2026-12-20T10:00:00Z', '2026-12-25T10:40:00Z'];
    const r = await t.post({ deviceId: DEVICE, events: [...times.map((time) => health({ time })), health()] });
    assert.equal(r.status, 200);
    assert.deepEqual(t.kept.map((k) => k.events.map((e) => e.at.toISOString())), [['2026-12-25T10:30:01.000Z']]);
  });

  it('needs the token of a staff account', async () => {
    const t = setup();
    const body = { deviceId: DEVICE, events: [health()] };
    assert.equal((await t.post(body, null)).status, 401);
    assert.equal((await t.post(body, 'Bearer nonsense')).status, 401);
    assert.equal((await t.post(body, `Bearer ${new TokenSigner().token(DRIVER, { is_anonymous: false })}`)).status, 401, 'signed by another key');
    assert.equal((await t.post(body, `Bearer ${t.signer.token(DRIVER)}`)).status, 404, 'a rider device');
    assert.equal((await setup({ verifier: null }).post(body)).status, 503);
    assert.equal(t.kept.length, 0);
  });

  it('refuses a body that is no batch', async () => {
    const t = setup();
    for (const body of ['', '{', '[]', {}, { deviceId: DEVICE }, { deviceId: '', events: [] }, { deviceId: `${DEVICE}\u0000`, events: [] }, { deviceId: 'x'.repeat(65), events: [] }, { deviceId: DEVICE, events: Array(MAX_EVENTS + 1).fill({}) }]) {
      assert.equal((await t.post(body)).status, 400, JSON.stringify(body).slice(0, 60));
    }
    assert.equal((await t.post('x'.repeat(65 * 1024))).status, 413);
    assert.equal(t.kept.length, 0);
  });

  it('a full batch from Crew fits', async () => {
    const t = setup();
    const r = await t.post({ deviceId: DEVICE, events: Array(MAX_EVENTS).fill(health({ warnings: ['batteryHot', 'fullChargeTooLong', 'batteryHealthNotGood'] })) });
    assert.equal(r.status, 200);
    assert.equal(t.kept[0]?.events.length, MAX_EVENTS);
  });

  it('503 when the write fails, and the log never holds the device ID', async () => {
    const t = setup({ store: { keepPhoneHealth: () => Promise.reject(new Error('connection lost')) } });
    assert.equal((await t.post({ deviceId: DEVICE, events: [health()] })).status, 503);
    assert.equal(t.logged.length, 1);
    assert.equal(t.logged.join().includes(DEVICE), false);
  });

  it('429 above the limit of a user', async () => {
    const t = setup({ limit: { perSecond: 0.2, burst: 2 }, nowMs: () => NOW });
    const body = { deviceId: DEVICE, events: [] };
    assert.deepEqual([(await t.post(body)).status, (await t.post(body)).status], [200, 200]);
    const r = await t.post(body);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('Retry-After')) >= 1);
  });
});
