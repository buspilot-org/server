/**
 * The live API's trips part (server#241, migration
 * 20270129210000_trip_instance_ended_at_index.sql) against the local
 * Supabase database (`npx supabase db reset` first):
 * - the whole part, a union of one index scan per condition, selects
 *   exactly what the conditions OR'd select (the access rules' window);
 * - stop events only of instances the live views can show: active ones
 *   and those of the operator's today or later.
 *
 * Creates its own live trip instances; removes everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
/** Ended an hour ago, service date three days back: in the part (ended within a day), no events. */
const ENDED_OLD_DAY = 'b2411000-0000-4000-8000-000000000001';
/** Ended an hour ago, service date the operator's today: in the part, with events. */
const ENDED_TODAY = 'b2411000-0000-4000-8000-000000000002';
/** Still active, service date three days back: with events. */
const ACTIVE_OLD_DAY = 'b2411000-0000-4000-8000-000000000003';
/** Ended ten days ago: not in the part. */
const LONG_AGO = 'b2411000-0000-4000-8000-000000000004';
const IDS = [ENDED_OLD_DAY, ENDED_TODAY, ACTIVE_OLD_DAY, LONG_AGO];

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;

async function cleanup(): Promise<void> {
  await sql`delete from public.trip_instance where id = any(${IDS}::uuid[])`;
}

describe('live trips part against the seeded database (server#241)', () => {
  before(async () => {
    await cleanup();
    const [op] = await sql<{ timezone: string }[]>`select timezone from public.operator where id = ${OPERATOR}`;
    assert.ok(op, 'seed operator missing: run npx supabase db reset');
    const today = sql`(now() at time zone ${op.timezone})::date`;
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by, status, started_at, ended_at) values
        (${ENDED_OLD_DAY}, ${OPERATOR}, ${today} - 3, 'live', 'driver', 'completed', now() - interval '2 hours', now() - interval '1 hour'),
        (${ENDED_TODAY}, ${OPERATOR}, ${today}, 'live', 'driver', 'completed', now() - interval '2 hours', now() - interval '1 hour'),
        (${ACTIVE_OLD_DAY}, ${OPERATOR}, ${today} - 3, 'live', 'driver', 'active', now() - interval '2 hours', null),
        (${LONG_AGO}, ${OPERATOR}, ${today} - 10, 'live', 'driver', 'completed', now() - interval '10 days', now() - interval '10 days')`;
    await sql`
      insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, state, arrived_at)
      select ${OPERATOR}, id, 1, 'arrived', now() - interval '90 minutes' from unnest(${IDS}::uuid[]) as id`;
  });

  after(async () => {
    await cleanup();
    await store.close();
  });

  it('selects exactly what the OR of its conditions selects', async () => {
    const whole = (await store.loadLiveSnapshot(['trips'])).instances ?? [];
    const ored = await sql<{ id: string }[]>`
      select ti.id from public.trip_instance ti
       where ti.service_date between current_date - 2 and current_date + 2
          or ti.status = 'active'
          or (ti.status = 'planned' and ti.service_date >= current_date - 1)
          or ti.ended_at > now() - interval '1 day'
          or exists (select 1 from public.subscription s where s.trip_instance_id = ti.id)`;
    assert.deepEqual(whole.map((i) => i.id).sort(), ored.map((r) => r.id).sort());
    const ids = new Set(whole.map((i) => i.id));
    assert.ok(ids.has(ENDED_OLD_DAY) && ids.has(ENDED_TODAY) && ids.has(ACTIVE_OLD_DAY));
    assert.ok(!ids.has(LONG_AGO));
  });

  it('loads stop events only of active trips and of the operator\'s today or later, whole or by id', async () => {
    const whole = new Map(((await store.loadLiveSnapshot(['trips'])).instances ?? []).map((i) => [i.id, i]));
    const byId = new Map((await store.loadLiveInstances(IDS)).map((i) => [i.id, i]));
    for (const loaded of [whole, byId]) {
      assert.deepEqual(loaded.get(ENDED_OLD_DAY)?.stopEvents, [], 'finished on an earlier day: no events');
      assert.equal(loaded.get(ENDED_TODAY)?.stopEvents.length, 1);
      assert.equal(loaded.get(ACTIVE_OLD_DAY)?.stopEvents.length, 1);
      assert.equal(loaded.has(LONG_AGO), false);
    }
  });

  it('uses the indexes, not a scan of trip_instance', async () => {
    // Small tables are scanned anyway; without sequential scans the planner must find an index for every branch.
    const plan = await sql.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      return tx<{ 'QUERY PLAN': string }[]>`
        explain select ti.id from public.trip_instance ti where ti.service_date between current_date - 2 and current_date + 2
        union select ti.id from public.trip_instance ti where ti.status = 'active'
        union select ti.id from public.trip_instance ti where ti.status = 'planned' and ti.service_date >= current_date - 1
        union select ti.id from public.trip_instance ti where ti.ended_at > now() - interval '1 day'
        union select s.trip_instance_id from public.subscription s where s.trip_instance_id is not null`;
    });
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');
    assert.doesNotMatch(text, /Seq Scan on trip_instance/, text);
    assert.match(text, /trip_instance_ended_at_idx/, text);
  });
});
