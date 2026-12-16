/**
 * Notifications only for statements that changed rows (server#248, migration
 * 20270128120000_notify_changed_rows.sql) against the local Supabase
 * database (`npx supabase db reset` first): what arrives on buspilot_live and
 * buspilot_shift. The triggers themselves are tested in pgTAP
 * (supabase/tests/62_notify_changed_rows_test.sql).
 *
 * Creates its own imported operator and staff user (ids c248…) and trip instances on a day
 * a month ahead, and removes them; the operator's public codes stay as gone
 * codes (they are never deleted).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const DEMO = 'd0000000-0000-4000-8000-000000000001';
const IMPORTED = 'c2480000-0000-4000-8000-000000000001';
const SOURCE = 'c2480000-0000-4000-8000-0000000000f1';
/** A feed key of its own per run: public codes are never deleted, only marked gone. */
const FEED = `${String(Date.now()).padStart(13, '0').slice(-13)}-nc`;
const SLUG = 'notify-changed-rows';
const USER = 'c2480000-0000-4000-8000-0000000000a1';
/** Payloads of the tables under test: a pg_cron job may notify others meanwhile (catalog_version). */
const TESTED = new Set(['route', 'route_slug_history', 'stop_slug_history', 'staff_role', 'public_code', 'trip_instance']);

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
const live: string[] = [];
let shift = 0;
/** A weekday a month ahead, inside the seed's calendars: no other test or the scheduler has trips there. */
let day = '';
const unlisten: (() => Promise<void>)[] = [];

async function cleanup(): Promise<void> {
  if (day) await sql`delete from public.trip_instance where operator_id = ${DEMO} and service_date = ${day}::date`;
  await sql`delete from public.gtfs_source where id = ${SOURCE}`;
  await sql`delete from public.operator where id = ${IMPORTED}`;
  await sql`delete from public.staff_role where user_id = ${USER}`;
  await sql`delete from auth.users where id = ${USER}`;
  await sql`delete from public.operator_slug_history where slug = ${SLUG}`;
}

/** Notifications since the last call, after those of the last commit arrived. */
async function received(): Promise<{ live: string[]; shift: number }> {
  await new Promise((r) => setTimeout(r, 300));
  const got = { live: live.splice(0).filter((p) => TESTED.has(p.replace(/:.*/, ''))), shift };
  shift = 0;
  return got;
}

describe('notifications only for statements that changed rows, against the seeded database', () => {
  before(async () => {
    // The first Tuesday 30 days ahead or later (not a Monday: Japan's holidays move to Mondays).
    const [row] = await sql<{ day: string }[]>`
      select (current_date + 30 + (9 - extract(isodow from current_date + 30)::int) % 7)::text as day`;
    day = row?.day ?? '';
    await cleanup();
    unlisten.push(await store.listenLiveChanges((p) => { live.push(p); }, () => undefined));
    unlisten.push(await store.listenShiftChanges(() => { shift++; }, () => undefined));
    await received();
  });

  after(async () => {
    for (const u of unlisten) await u();
    await cleanup();
    await store.close();
  });

  it('notifies a table for a statement with rows, and nothing for one without', async () => {
    await sql`update public.route set name = name where false`;
    await sql`delete from public.route_slug_history where false`;
    await sql`insert into public.stop_slug_history (stop_id, slug) select stop_id, slug from public.stop_slug_history where false`;
    assert.deepEqual(await received(), { live: [], shift: 0 }, 'no rows: nothing');

    await sql`update public.route set name = name where operator_id = ${DEMO}`;
    assert.deepEqual(await received(), { live: ['route'], shift: 0 }, 'rows: the table, once');
  });

  it('notifies staff_role only when who has which role changes', async () => {
    await sql`insert into auth.users (id) values (${USER})`;
    await sql`insert into public.staff_role (operator_id, user_id, role) values (${DEMO}, ${USER}, 'driver')`;
    assert.deepEqual(await received(), { live: ['staff_role'], shift: 0 }, 'a new role');

    await sql`update public.staff_role set seen_at = now(), display_name = 'N' where user_id = ${USER}`;
    await sql`update public.staff_role set role = role where user_id = ${USER}`;
    await sql`update public.staff_role set role = 'owner' where false`;
    assert.deepEqual(await received(), { live: [], shift: 0 }, 'seen_at, a name, the same role or no row: nothing');

    await sql`update public.staff_role set role = 'editor' where user_id = ${USER}`;
    assert.deepEqual(await received(), { live: ['staff_role'], shift: 0 }, 'a role change');

    await sql`delete from public.staff_role where user_id = ${USER}`;
    assert.deepEqual(await received(), { live: ['staff_role'], shift: 0 }, 'a role removed');
  });

  it('notifies shift changes only with rows', async (t) => {
    await sql`update public.shift set ended_at = now() where false`;
    await sql`update public.shift set ended_at = ended_at where id = '00000000-0000-4000-8000-000000000000'`;
    assert.deepEqual(await received(), { live: [], shift: 0 }, 'no rows: nothing');
    const [s] = await sql<{ id: string }[]>`select id from public.shift order by id limit 1`;
    if (!s) { t.skip('the seed has no shift'); return; }
    await sql`update public.shift set ended_at = ended_at where id = ${s.id}`;
    assert.deepEqual(await received(), { live: [], shift: 1 }, 'a row: notified');
  });

  it('notifies nothing when the scheduler finds the trips created already', async (t) => {
    const [first] = await sql<{ n: number }[]>`select private.create_trip_instances(${day}::date, ${day}::date, ${DEMO}) as n`;
    // The seed's calendars end some day: then there is nothing to create.
    if ((first?.n ?? 0) === 0) { t.skip(`the seed has no trips on ${day}`); return; }
    const got = await received();
    assert.ok(got.live.length > 0 && got.live.every((p) => p === 'trip_instance' || p.startsWith('trip_instance:')), 'created: notified');
    const [again] = await sql<{ n: number }[]>`select private.create_trip_instances(${day}::date, ${day}::date, ${DEMO}) as n`;
    assert.equal(again?.n, 0);
    assert.deepEqual(await received(), { live: [], shift: 0 }, 'nothing created: nothing');
  });

  it('notifies public codes once when a feed file is built, not when nothing changed', async () => {
    await sql`
      insert into public.operator (id, slug, name, source, default_visibility)
      values (${IMPORTED}, ${SLUG}, ${sql.json({ ja: '通知町' })}, 'import', 'public')`;
    await sql`
      insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key)
      values (${SOURCE}, 'notifychangedrows', 'nc', ${IMPORTED}, ${FEED})`;
    await received();
    const build = (): Promise<{ issued: number; revived: number; gone: number }[]> => sql`
      select issued, revived, gone from private.sync_public_codes_of_feed(${FEED}, ${[`${FEED}:R1`]}, ${[`${FEED}:S1`]})`;

    assert.deepEqual([...await build()], [{ issued: 2, revived: 0, gone: 0 }]);
    assert.deepEqual(await received(), { live: ['public_code'], shift: 0 }, 'codes issued');

    assert.deepEqual([...await build()], [{ issued: 0, revived: 0, gone: 0 }]);
    assert.deepEqual(await received(), { live: [], shift: 0 }, 'the same feed built again: nothing');
  });
});
