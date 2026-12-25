/**
 * The public API (server#452) against the local Supabase database: a key an
 * owner makes works within moments, one that is ended stops, the plan
 * switches it off and on, and the requests are counted; and a trip with its
 * vehicle and GTFS route_id as the database has them (server#453). Removes
 * everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Hono } from 'hono';
import { ApiKeys, PgApiKeyStore } from '../../src/api/keys.ts';
import { ApiNotices, PgApiNoticeStore } from '../../src/api/notices.ts';
import { mountPublicApi } from '../../src/http/public-api.ts';
import { Directory } from '../../src/live/directory.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import type { ViewContext } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { assertDescribed } from '../openapi.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'a4520000-0000-4000-8000-000000000001';
const OWNER = 'a4520000-0000-4000-8000-0000000000a1';
const ROUTE = 'a4520000-0000-4000-8000-0000000000b1';

const store = new PgStore(DATABASE_URL, { max: 2 });
const { sql } = store;
const keys = new ApiKeys({ store: new PgApiKeyStore(sql), log: silentLogger, now: () => new Date(), maxAgeS: 300, debounceMs: 10 });
const operators = new Map([[OPERATOR, { name: { en: 'API test' }, timezone: 'Asia/Tokyo' }]]);
/** What the hub would have; a test can put a whole directory here. */
let dir = { operators } as unknown as Directory;
const app = new Hono();
mountPublicApi(app, {
  host: null, log: silentLogger,
  deps: { keys, notices: new ApiNotices({ store: new PgApiNoticeStore(sql) }), hub: { fresh: true, context: (): ViewContext => ({ dir, runtime: () => undefined, fix: () => undefined, atStartStop: () => undefined, now: new Date(), staleAfterS: 120 }) }, log: silentLogger, clientIpHeader: null },
});

interface Key { id: string; key: string }

async function asOwner<T>(statement: string): Promise<T> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: OWNER, role: 'authenticated' })}, true)`;
    const [r] = await tx.unsafe<{ v: T }[]>(`select ${statement} as v`);
    assert.ok(r);
    return r.v;
  });
}

const get = async (key: string, path = '/operator'): Promise<Response> => await app.request(`/api/v1${path}`, { headers: { Authorization: `Bearer ${key}` } });

/** Asks until the answer has this status (the change arrives by notification). */
async function answers(key: string, status: number): Promise<unknown> {
  let r = await get(key);
  for (let i = 0; i < 40 && r.status !== status; i++) {
    await new Promise((res) => setTimeout(res, 50));
    r = await get(key);
  }
  assert.equal(r.status, status);
  return assertDescribed('/operator', r);
}

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OPERATOR}`;
  await sql`delete from auth.users where id = ${OWNER}`;
}

describe('public API against the database', () => {
  let key: Key;
  let enforcedBefore = false;

  before(async () => {
    await cleanup();
    const [s] = await sql<{ enforce_limits: boolean }[]>`select enforce_limits from private.billing_setting`;
    enforcedBefore = s?.enforce_limits ?? false;
    await sql`insert into auth.users (id, email) values (${OWNER}, 'owner@public-api.example.org')`;
    // A new slug each run: slugs are never used again for another operator.
    await sql`insert into public.operator (id, slug, name, timezone, plan) values (${OPERATOR}, ${`public-api-${String(Date.now())}`}, '{"en": "API test"}', 'Asia/Tokyo', 'public_transport')`;
    await sql`insert into public.staff_role (operator_id, user_id, role) values (${OPERATOR}, ${OWNER}, 'owner')`;
    await sql`insert into public.route (id, operator_id, slug, name) values (${ROUTE}, ${OPERATOR}, 'loop', '{"en": "Loop"}')`;
    await keys.refresh();
  });
  after(async () => {
    await keys.close();
    await sql`update private.billing_setting set enforce_limits = ${enforcedBefore}`;
    await cleanup();
    await store.close();
  });

  it('a key made just now works, with its own permissions and routes', async () => {
    key = await asOwner<Key>(`public.create_api_key('${OPERATOR}', 'Board', false, '{${ROUTE}}', '{trips:read,positions:read}', '2030-01-01T00:00:00Z')`);
    assert.deepEqual(await answers(key.key, 200), {
      name: { en: 'API test' }, timezone: 'Asia/Tokyo',
      key: { permissions: ['trips:read', 'positions:read'], allRoutes: false, routeIds: [ROUTE], expiresAt: '2030-01-01T00:00:00.000Z' },
    });
  });

  it('its last route deleted: it covers none, not all', async () => {
    await sql`delete from public.route where id = ${ROUTE}`;
    for (let i = 0; i < 40 && keys.find(key.key)?.routeIds.length !== 0; i++) await new Promise((r) => setTimeout(r, 50));
    const body = await answers(key.key, 200) as { key: { allRoutes: boolean; routeIds: string[] } };
    assert.deepEqual([body.key.allRoutes, body.key.routeIds], [false, []]);
  });

  it('refused without the plan, works again with it', async () => {
    // Without enforced limits every operator has everything.
    await sql`update private.billing_setting set enforce_limits = true`;
    await answers(key.key, 200);
    await sql`insert into public.operator_entitlement_override (operator_id, key, value, reason) values (${OPERATOR}, 'public_api', 'false', 'test')`;
    assert.equal((await answers(key.key, 403) as { code: string }).code, 'plan_required');
    await sql`delete from public.operator_entitlement_override where operator_id = ${OPERATOR}`;
    await answers(key.key, 200);
  });

  it('replaced: both work; the old one ended: 401 within moments', async () => {
    const next = await asOwner<Key>(`public.replace_api_key('${key.id}', false, null)`);
    await answers(next.key, 200);
    await answers(key.key, 200);
    await asOwner<boolean>(`public.end_api_key('${key.id}')`);
    assert.equal((await answers(key.key, 401) as { code: string }).code, 'key_invalid');
    await answers(next.key, 200);
  });

  it('requests are added per key and day; an ended key is not counted', async () => {
    const usage = async (id: string): Promise<{ n: number; used: boolean } | undefined> => (await sql<{ n: number; used: boolean }[]>`
      select sum(u.requests)::int as n, bool_and(k.last_used_on = (now() at time zone 'Asia/Tokyo')::date) as used
        from private.api_key k join private.api_key_usage u on u.key_id = k.id where k.id = ${id} group by k.id`)[0];
    const counted = await asOwner<Key>(`public.create_api_key('${OPERATOR}', 'Counted', true)`);
    await answers(counted.key, 200);
    await keys.flush();
    assert.deepEqual(await usage(counted.id), { n: 1, used: true }, 'tries before the key was known are not counted');
    const ended = await usage(key.id);
    for (let i = 0; i < 3; i++) await get(counted.key);
    await get(key.key);
    await keys.flush();
    assert.deepEqual(await usage(counted.id), { n: 4, used: true });
    assert.deepEqual(await usage(key.id), ended);
  });

  it('a trip: the vehicle with its own ID, a new name within moments, the route_id of the published file (server#453)', async () => {
    const [route, vehicle, pattern, instance, code] = ['a4530000-0000-4000-8000-0000000000b1', 'a4530000-0000-4000-8000-0000000000c1', 'a4530000-0000-4000-8000-0000000000d1', 'a4530000-0000-4000-8000-0000000000e1', 'a453rt'];
    await sql`delete from public.gtfs_feed where feed_code = ${code}`;
    try {
      const board = await asOwner<Key>(`public.create_api_key('${OPERATOR}', 'Trips', true, null, '{trips:read,positions:read,vehicles:read}')`);
      await sql`insert into public.route (id, operator_id, slug, name, visibility) values (${route}, ${OPERATOR}, 'line', '{"en": "Line"}', 'public')`;
      await sql`insert into public.vehicle (id, operator_id, name) values (${vehicle}, ${OPERATOR}, 'Bus 1')`;
      const stops = await sql<{ id: string }[]>`
        insert into public.stop (operator_id, name, location)
        select ${OPERATOR}::uuid, jsonb_build_object('en', 'Stop ' || n), extensions.st_setsrid(extensions.st_makepoint(135 + n / 100.0, 34.7), 4326)::extensions.geography from generate_series(1, 2) n
        returning id`;
      await sql`insert into public.trip_pattern (id, operator_id, route_id, name) values (${pattern}, ${OPERATOR}, ${route}, '{"en": "There"}')`;
      for (const [n, st] of stops.entries()) {
        await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_id, stop_sequence, arrival_offset, departure_offset) values (${OPERATOR}, ${pattern}, ${st.id}, ${n + 1}, ${n * 600}, ${n * 600})`;
      }
      await sql`
        insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title, vehicle_id, pattern_id, planned_start)
        values (${instance}, ${OPERATOR}, (now() at time zone 'Asia/Tokyo')::date, 'live', 'driver', '{"en": "Extra"}', ${vehicle}, ${pattern}, now() + interval '1 hour')`;
      await sql`insert into public.gtfs_feed (feed_code, operator_id, version, realtime) values (${code}, ${OPERATOR}, 'v1', ${sql.json({ v: 1, routes: { [route]: 'line-1' }, patterns: {}, calendars: {}, trips: {} })})`;
      await sql`insert into public.gtfs_publication (operator_id, enabled) values (${OPERATOR}, true) on conflict (operator_id) do update set enabled = true`;
      dir = new Directory(await store.loadLiveSnapshot() as LiveSnapshot);

      // A new file tells the keys nothing: the read every minute finds it. The names come just after the keys.
      await keys.refresh();
      for (let i = 0; i < 40 && !keys.names.gtfsRoutes.has(route); i++) await new Promise((r) => setTimeout(r, 50));
      const routes = await assertDescribed('/routes', await get(board.key, '/routes')) as { routes: { id: string; gtfsRouteId: string | null }[] };
      assert.deepEqual(routes.routes.map((r) => [r.id, r.gtfsRouteId]), [[route, 'line-1']]);
      interface Trip { kind: string; status: string; vehicle: { id: string; name: string } | null; stops: { coordinates: object | null }[] }
      const ask = async (): Promise<Trip> => await assertDescribed('/trips/{id}', await get(board.key, `/trips/${instance}`)) as Trip;
      const first = await ask();
      assert.deepEqual([first.kind, first.status, first.vehicle?.name], ['extra', 'planned', 'Bus 1']);
      assert.deepEqual(first.stops.map((x) => x.coordinates), [{ lat: 34.7, lon: 135.01 }, { lat: 34.7, lon: 135.02 }]);
      const apiId = first.vehicle?.id ?? '';
      assert.match(apiId, /^[0-9a-f]{32}$/);
      assert.notEqual(apiId, vehicle.replaceAll('-', ''));
      assert.ok(!JSON.stringify(first).includes(vehicle));

      await sql`update public.vehicle set name = 'Bus 1a' where id = ${vehicle}`;
      let t = await ask();
      for (let i = 0; i < 40 && t.vehicle?.name !== 'Bus 1a'; i++) {
        await new Promise((r) => setTimeout(r, 50));
        t = await ask();
      }
      assert.deepEqual(t.vehicle, { id: apiId, name: 'Bus 1a' });
    } finally {
      dir = { operators } as unknown as Directory;
      await sql`delete from public.gtfs_feed where feed_code = ${code}`;
    }
  });
});
