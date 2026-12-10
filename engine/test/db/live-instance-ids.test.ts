/**
 * Trip instance changes by id (server#241, migration
 * 20270120100000_live_trip_instance_ids.sql) against the local Supabase
 * database (`npx supabase db reset` first): the payloads on buspilot_live,
 * and the live API's load of single instances, which must match the whole
 * trips part.
 *
 * Works on tomorrow (database date) with its own live trip instances, so
 * they stay in the trips part's window whenever it runs; removes everything
 * it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const PATTERN = 'd0000000-0000-4000-8000-000000000301';
const ONE = 'b2410000-0000-4000-8000-000000000001';
/** 101 instances, one statement: over the trigger's limit of 100. */
const BULK = Array.from({ length: 101 }, (_, n) => `b2410000-0000-4000-8000-1${String(n).padStart(11, '0')}`);

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
const payloads: string[] = [];
let unlisten: (() => Promise<void>) | null = null;

async function cleanup(): Promise<void> {
  await sql`delete from public.trip_instance where id = any(${[ONE, ...BULK]}::uuid[])`;
}

/** Payloads received since the last call, after the notifications of the last commit arrived. */
async function received(): Promise<string[]> {
  await new Promise((r) => setTimeout(r, 300));
  return payloads.splice(0).filter((p) => p === 'trip_instance' || p === 'trip_instance_stop' || p.startsWith('trip_instance:'));
}

describe('trip instance changes by id against the seeded database', () => {
  let stopIds: string[] = [];

  before(async () => {
    await cleanup();
    stopIds = (await sql<{ stop_id: string }[]>`
      select stop_id from public.pattern_stop where pattern_id = ${PATTERN} order by stop_sequence`).map((r) => r.stop_id);
    assert.ok(stopIds.length >= 2, 'seed pattern missing: run npx supabase db reset');
    unlisten = await store.listenLiveChanges((p) => { payloads.push(p); }, () => undefined);
    await received();
  });

  after(async () => {
    await unlisten?.();
    await cleanup();
    await store.close();
  });

  it('notifies the id of an inserted, updated or deleted instance and of its planned stops', async () => {
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title)
      values (${ONE}, ${OPERATOR}, current_date + 1, 'live', 'driver', ${sql.json({ en: 'Tour' })})`;
    assert.deepEqual(await received(), [`trip_instance:${ONE}`], 'insert');

    await sql`
      insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values
        (${OPERATOR}, ${ONE}, 10, ${stopIds[0] ?? ''}), (${OPERATOR}, ${ONE}, 20, ${stopIds[1] ?? ''})`;
    assert.deepEqual(await received(), [`trip_instance:${ONE}`], 'planned stops: once for both rows');

    await sql`update public.trip_instance_stop set planned_arrival = now() + interval '1 day' where trip_instance_id = ${ONE}`;
    assert.deepEqual(await received(), [`trip_instance:${ONE}`], 'planned stop update');

    await sql.begin(async (tx) => {
      await tx`update public.trip_instance set title = ${sql.json({ en: 'Tour 2' })} where id = ${ONE}`;
      await tx`update public.trip_instance set visible_until = now() + interval '3 days' where id = ${ONE}`;
    });
    assert.deepEqual(await received(), [`trip_instance:${ONE}`], 'two updates in one transaction: once');

    await sql`update public.trip_instance set progress_m = progress_m where id = ${ONE}`;
    await sql`update public.trip_instance_stop set planned_arrival = null where false`;
    await sql`insert into public.trip_instance (id, operator_id, service_date, kind, started_by) select ${ONE}, ${OPERATOR}, current_date + 1, 'live', 'driver' where false`;
    assert.deepEqual(await received(), [], 'no notification for progress columns or statements without rows');

    await sql`delete from public.trip_instance_stop where trip_instance_id = ${ONE} and stop_sequence = 20`;
    assert.deepEqual(await received(), [`trip_instance:${ONE}`], 'planned stop delete');

    await sql`delete from public.trip_instance where id = ${ONE}`;
    // The cascade deletes its planned stop, which notifies the same id.
    assert.deepEqual(await received(), [`trip_instance:${ONE}`], 'delete');
  });

  it('notifies the table for more than 100 instances in one statement', async () => {
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by)
      select id, ${OPERATOR}, current_date + n::integer, 'live', 'driver'
        from unnest(${BULK}::uuid[]) with ordinality as x(id, n)`;
    assert.deepEqual(await received(), ['trip_instance'], 'bulk insert');
    await sql`delete from public.trip_instance where id = any(${BULK.slice(0, 100)}::uuid[])`;
    assert.deepEqual((await received()).length, 100, 'delete of 100: by id');
    await sql`delete from public.trip_instance where id = any(${BULK}::uuid[])`;
    assert.deepEqual(await received(), [`trip_instance:${BULK[100] ?? ''}`]);
  });

  it('loads single instances exactly as the whole trips part has them', async () => {
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title)
      values (${ONE}, ${OPERATOR}, current_date + 1, 'live', 'driver', ${sql.json({ en: 'Tour' })})`;
    await sql`
      insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values
        (${OPERATOR}, ${ONE}, 10, ${stopIds[0] ?? ''}), (${OPERATOR}, ${ONE}, 20, ${stopIds[1] ?? ''})`;
    const whole = (await store.loadLiveSnapshot(['trips'])).instances ?? [];
    assert.ok(whole.some((i) => i.id === ONE));
    const byId = new Map((await store.loadLiveInstances(whole.map((i) => i.id))).map((i) => [i.id, i]));
    assert.equal(byId.size, whole.length);
    for (const i of whole) assert.deepEqual(byId.get(i.id), i, `instance ${i.id}`);
    assert.deepEqual((await store.loadLiveInstances([ONE]))[0]?.plannedStops.map((p) => p.sequence), [10, 20]);

    await sql`delete from public.trip_instance where id = ${ONE}`;
    assert.deepEqual(await store.loadLiveInstances([ONE]), [], 'deleted: not returned');
    assert.deepEqual(await store.loadLiveInstances([]), []);
  });
});
