/**
 * Notices through the public API (server#454) against the local Supabase
 * database, over HTTP with real keys: a draft and a published notice, the
 * same request several times at once, the push, what other keys and riders
 * see, a person taking over, and a key that ended. The rules one by one:
 * supabase/tests/95_api_notices_test.sql. Removes everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Hono } from 'hono';
import { ApiKeys, PgApiKeyStore } from '../../src/api/keys.ts';
import { ApiNotices, PgApiNoticeStore, type ApiNotice } from '../../src/api/notices.ts';
import { mountPublicApi } from '../../src/http/public-api.ts';
import type { Directory } from '../../src/live/directory.ts';
import type { ViewContext } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { assertDescribed } from '../openapi.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'a4540000-0000-4000-8000-000000000001';
const OWNER = 'a4540000-0000-4000-8000-0000000000a1';
const ROUTE = 'a4540000-0000-4000-8000-0000000000b1';
const OTHER_ROUTE = 'a4540000-0000-4000-8000-0000000000b2';

const store = new PgStore(DATABASE_URL, { max: 4 });
const { sql } = store;
const keys = new ApiKeys({ store: new PgApiKeyStore(sql), log: silentLogger, now: () => new Date(), maxAgeS: 300, debounceMs: 10 });
let pushes = 0;
const notices = new ApiNotices({ store: new PgApiNoticeStore(sql), onPush: () => { pushes++; } });
const dir = { operators: new Map([[OPERATOR, { name: { en: 'API test' }, timezone: 'Asia/Tokyo' }]]), instances: new Map() } as unknown as Directory;
const app = new Hono();
mountPublicApi(app, {
  host: null, log: silentLogger,
  deps: { keys, notices, hub: { fresh: true, context: (): ViewContext => ({ dir, runtime: () => undefined, fix: () => undefined, atStartStop: () => undefined, now: new Date(), staleAfterS: 120 }) }, log: silentLogger, clientIpHeader: null },
});

interface Key { id: string; key: string }
interface Answer { notice: ApiNotice; warnings: { code: string }[] }

async function asOwner(statement: string): Promise<unknown> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: OWNER, role: 'authenticated' })}, true)`;
    const [r] = await tx.unsafe<{ v: unknown }[]>(`select ${statement} as v`);
    return r?.v;
  });
}

const ask = async (key: Key, method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<Response> => await app.request(`/api/v1${path}`, {
  method,
  headers: {
    Authorization: `Bearer ${key.key}`,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey }),
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function makeKey(name: string, permissions: string, routes: string | null = null): Promise<Key> {
  const key = await asOwner(`public.create_api_key('${OPERATOR}', '${name}', ${String(routes === null)}, ${routes === null ? 'null' : `'{${routes}}'`}, '{${permissions}}')`) as Key;
  for (let i = 0; i < 40 && !keys.find(key.key); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(keys.find(key.key));
  return key;
}

const listed = async (key: Key): Promise<string[]> => {
  const r = await ask(key, 'GET', '/notices');
  assert.equal(r.status, 200);
  return (await assertDescribed('/notices', r) as { notices: ApiNotice[] }).notices.map((n) => n.title.ja ?? '').sort();
};
const codeOf = async (r: Response): Promise<[number, string]> => [r.status, (await r.json() as { code: string }).code];
const notice = (title: string, more: object = {}): object => ({ target: { route: ROUTE }, category: 'delay', title: { ja: title, en: title }, body: { ja: '本文', en: 'Text' }, ...more });

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OPERATOR}`;
  await sql`delete from auth.users where id = ${OWNER}`;
}

describe('notices of the public API against the database', () => {
  let drafts: Key;
  let sender: Key;
  let draftId = '';

  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, email) values (${OWNER}, 'owner@public-api-notices.example.org')`;
    await sql`insert into public.operator (id, slug, name, timezone, plan) values (${OPERATOR}, ${`api-notices-${String(Date.now())}`}, '{"en": "API test"}', 'Asia/Tokyo', 'public_transport')`;
    await sql`insert into public.staff_role (operator_id, user_id, role) values (${OPERATOR}, ${OWNER}, 'owner')`;
    await sql`insert into public.route (id, operator_id, slug, name, visibility) values (${ROUTE}, ${OPERATOR}, 'one', '{"en": "One"}', 'public'), (${OTHER_ROUTE}, ${OPERATOR}, 'two', '{"en": "Two"}', 'public')`;
    await keys.refresh();
    drafts = await makeKey('Drafts', 'notices:read,notices:draft', ROUTE);
    sender = await makeKey('Sender', 'notices:read,notices:publish');
  });
  after(async () => {
    await keys.close();
    await cleanup();
    await store.close();
  });

  it('a draft: made, read, changed; the texts arrive as they were sent', async () => {
    const text = { ja: '「雪」のため\n遅れます 🚌 \\ "', en: 'It\'s late' };
    const r = await ask(drafts, 'POST', '/notices', notice('draft', { body: text, endsAt: '2027-01-16T00:00:00+09:00' }), 'draft-1');
    assert.equal(r.status, 201);
    const { notice: n } = await assertDescribed('/notices', r, 'post') as Answer;
    draftId = n.id;
    assert.deepEqual([n.state, n.body, n.endsAt, n.push, n.own], ['draft', text, '2027-01-15T15:00:00.000Z', null, true]);
    assert.deepEqual(await listed(drafts), ['draft'], 'also when the list was read a moment ago');
    assert.deepEqual(await listed(sender), [], 'another key does not see it');
    const changed = await ask(drafts, 'PATCH', `/notices/${draftId}`, { title: { ja: 'draft 2' }, endsAt: null });
    assert.equal(changed.status, 200);
    const c = await assertDescribed('/notices/{id}', changed, 'patch') as Answer;
    assert.deepEqual([c.notice.title, c.notice.body, c.notice.endsAt, c.warnings.map((w) => w.code)], [{ ja: 'draft 2' }, text, null, ['language_missing']]);
    assert.deepEqual(await listed(drafts), ['draft 2']);
  });

  it('what the key may not do is refused, and nothing is written', async () => {
    assert.deepEqual(await codeOf(await ask(drafts, 'POST', '/notices', notice('x', { publish: true }), 'x-1')), [403, 'permission_required']);
    assert.deepEqual(await codeOf(await ask(drafts, 'POST', '/notices', notice('x', { target: { route: OTHER_ROUTE } }), 'x-2')), [404, 'not_found']);
    assert.deepEqual(await codeOf(await ask(sender, 'PATCH', `/notices/${draftId}`, { endsAt: null })), [404, 'not_found']);
    assert.deepEqual(await codeOf(await ask(sender, 'POST', '/notices', notice('x', { endsAt: '2020-01-01T00:00:00Z' }), 'x-3')), [400, 'invalid_notice']);
    const [n] = await sql<{ n: number }[]>`select count(*)::int as n from public.post where operator_id = ${OPERATOR}`;
    assert.equal(n?.n, 1);
  });

  it('the same request many times at once: one notice, one push', async () => {
    const body = notice('snow', { category: 'cancellation', endsAt: new Date(Date.now() + 3_600_000).toISOString(), publish: true, push: true });
    const all = await Promise.all(Array.from({ length: 12 }, () => ask(sender, 'POST', '/notices', body, 'snow-1')));
    const answers = await Promise.all(all.map(async (r) => await r.json() as Answer));
    assert.deepEqual([...new Set(all.map((r) => r.status))], [201]);
    assert.equal(new Set(answers.map((a) => JSON.stringify(a))).size, 1, 'all get the same answer');
    assert.equal(pushes, 1);
    const id = answers[0]?.notice.id ?? '';
    const claimed = await Promise.all([1, 2].map(() => sql<{ post_id: string }[]>`select post_id from private.claim_post_pushes()`));
    assert.equal(claimed.flat().filter((c) => c.post_id === id).length, 1);
    assert.deepEqual(await codeOf(await ask(sender, 'POST', '/notices', notice('other'), 'snow-1')), [422, 'idempotency_key_reused']);
    assert.deepEqual(await listed(drafts), ['draft 2', 'snow'], 'riders see it, so other keys of the route do too');
    const [row] = await sql<{ created_by: string | null; post: string; name: string }[]>`
      select p.created_by, row_to_json(p)::text as post, a.key_name as name from public.post p join public.api_notice a on a.post_id = p.id where p.id = ${id}`;
    assert.equal(row?.created_by, null);
    assert.equal(row.name, 'Sender');
    assert.ok(!row.post.includes('Sender'), 'what riders can read does not name the key');

    assert.equal((await ask(sender, 'POST', `/notices/${id}/withdraw`)).status, 204);
    assert.equal((await ask(sender, 'POST', `/notices/${id}/withdraw`)).status, 204);
    assert.deepEqual(await listed(drafts), ['draft 2']);
    const over = await assertDescribed('/notices/{id}', await ask(sender, 'GET', `/notices/${id}`)) as ApiNotice;
    assert.equal(over.state, 'ended');
  });

  it('different requests at once do not pass the limit together', async () => {
    const all = await Promise.all(Array.from({ length: 14 }, (_, i) => ask(sender, 'POST', '/notices', notice(`p${String(i)}`, { push: true }), `limit-${String(i)}`)));
    const refused = all.filter((r) => r.status === 429);
    assert.equal(all.filter((r) => r.status === 201).length, 9, 'one of the ten was used before');
    assert.equal(refused.length, 5);
    assert.ok(refused[0]);
    assert.ok(Number(refused[0].headers.get('retry-after')) > 3500);
    assert.deepEqual(await codeOf(refused[0]), [429, 'notice_limit']);
  });

  it('once a person has saved it, a key for drafts cannot change it', async () => {
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: OWNER, role: 'authenticated' })}, true)`;
      await tx`set local role authenticated`;
      await tx`update public.post set title = '{"ja": "checked"}' where id = ${draftId}`;
      const [seen] = await tx<{ key_name: string; person: boolean }[]>`select key_name, person_at is not null as person from public.api_notice where post_id = ${draftId}`;
      assert.deepEqual({ ...seen }, { key_name: 'Drafts', person: true });
    });
    assert.deepEqual(await codeOf(await ask(drafts, 'PATCH', `/notices/${draftId}`, { title: { ja: 'X' } })), [409, 'notice_locked']);
    assert.deepEqual(await codeOf(await ask(drafts, 'POST', `/notices/${draftId}/withdraw`)), [409, 'notice_locked']);
  });

  /** Asks while `change` is done but not committed yet; the answer once it is. */
  async function during(change: (tx: typeof sql) => Promise<unknown>, request: () => Promise<Response>): Promise<Response> {
    let asked: Promise<Response> | undefined;
    await sql.begin(async (tx) => {
      await change(tx as unknown as typeof sql);
      let answered = false;
      asked = request().finally(() => { answered = true; });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(answered, false, 'it waits');
    });
    assert.ok(asked);
    return await asked;
  }

  it('a person saves at the same moment, or the route is deleted: the write waits, and then knows', async () => {
    const made = await (await ask(drafts, 'POST', '/notices', notice('race'), 'race-1')).json() as Answer;
    const path = `/notices/${made.notice.id}`;
    const changed = await during(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: OWNER, role: 'authenticated' })}, true)`;
      await tx`set local role authenticated`;
      await tx`update public.post set title = '{"ja": "by a person"}' where id = ${made.notice.id}`;
    }, () => ask(drafts, 'PATCH', path, { title: { ja: 'X' } }));
    assert.deepEqual(await codeOf(changed), [409, 'notice_locked']);
    const created = await during((tx) => tx`delete from public.route where id = ${OTHER_ROUTE}`, () => ask(sender, 'POST', '/notices', notice('y', { target: { route: OTHER_ROUTE } }), 'race-2'));
    assert.deepEqual(await codeOf(created), [404, 'not_found']);
  });

  it('a key that ended writes nothing, even before the engine has heard of it; its notices stay', async () => {
    const key = keys.find(drafts.key);
    assert.ok(key);
    await asOwner(`public.end_api_key('${drafts.id}')`);
    const n = { routeId: ROUTE, category: 'delay' as const, title: { ja: 'x' }, body: { ja: 'x' }, endsAt: null, push: false, publish: false };
    assert.deepEqual(await notices.create(key, 'late-1', n), { status: 'key_invalid' });
    assert.deepEqual(await notices.withdraw(key, draftId), { status: 'key_invalid' });
    for (let i = 0; i < 40 && keys.find(drafts.key); i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await codeOf(await ask(drafts, 'GET', '/notices')), [401, 'key_invalid']);
    const [left] = await sql<{ n: number }[]>`select count(*)::int as n from public.post where id = ${draftId}`;
    assert.equal(left?.n, 1);
  });
});
