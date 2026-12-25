/**
 * The public API (server#452) against the local Supabase database: a key an
 * owner makes works within moments, one that is ended stops, the plan
 * switches it off and on, and the requests are counted. Removes everything
 * it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Hono } from 'hono';
import { ApiKeys, PgApiKeyStore } from '../../src/api/keys.ts';
import { mountPublicApi } from '../../src/http/public-api.ts';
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
const app = new Hono();
mountPublicApi(app, {
  host: null, log: silentLogger,
  deps: { keys, hub: { fresh: true, context: () => ({ dir: { operators } }) as unknown as ViewContext }, log: silentLogger, clientIpHeader: null },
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

const get = async (key: string): Promise<Response> => await app.request('/api/v1/operator', { headers: { Authorization: `Bearer ${key}` } });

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
});
