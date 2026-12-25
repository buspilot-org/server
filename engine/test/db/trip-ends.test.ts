/**
 * Trip ends against the local Supabase database (`npx supabase db reset`
 * first): a trip cancelled in Office or ended early by the crew notifies the
 * engine at once (LISTEN buspilot_trip_ended, server#237); the engine's own
 * status writes do not. Also two people, or a person and the starting bus, at
 * the same moment (end_trip_early with p_only_planned, server#512). Creates its
 * own live trips and editors on the demo operator and removes them afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const TRIPS = ['d0000000-0000-4000-8000-0000000007e1', 'd0000000-0000-4000-8000-0000000007e2', 'd0000000-0000-4000-8000-0000000007e3', 'd0000000-0000-4000-8000-0000000007e4'];
const EDITORS = ['d0000000-0000-4000-8000-0000000007f1', 'd0000000-0000-4000-8000-0000000007f2'];

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;

async function cleanup(): Promise<void> {
  await sql`delete from public.trip_instance where id = any(${TRIPS}::uuid[])`;
  await sql`delete from auth.users where id = any(${EDITORS}::uuid[])`;
}

type Tx = Parameters<Parameters<typeof sql.begin>[1]>[0];

/** Cancels the trip as this editor, only while it has not started. */
async function cancelPlanned(tx: Tx, editor: string, trip: string): Promise<unknown> {
  await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: editor, role: 'authenticated' })}, true)`;
  await tx`set local role authenticated`;
  const rows = await tx`select public.end_trip_early(${trip}, null, true) as r`;
  await tx`reset role`;
  return rows[0]?.r;
}

/** Runs `first`, starts `second` on another connection, and commits the first only once the second waits for it. */
async function overlap<A, B>(first: (tx: Tx) => Promise<A>, second: (tx: Tx) => Promise<B>): Promise<[A, B]> {
  let later: Promise<B> | undefined;
  const a = await sql.begin(async (tx) => {
    const result = await first(tx);
    let pid = 0;
    later = sql.begin(async (tx2) => {
      pid = Number((await tx2`select pg_backend_pid() as pid`)[0]?.pid);
      return second(tx2);
    });
    later.catch(() => undefined); // awaited below
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i++) {
      await new Promise((r) => setTimeout(r, 20));
      waiting = (await tx`select cardinality(pg_blocking_pids(${pid})) > 0 as w`)[0]?.w === true;
    }
    assert.ok(waiting, 'the second one waits for the first');
    return result;
  }) as A;
  return [a, await (later as Promise<B>)];
}

async function settle(until: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !until(); i++) await new Promise((r) => setTimeout(r, 20));
}

describe('PgStore: trip ends', () => {
  before(async () => {
    await cleanup();
    for (const id of TRIPS) {
      await sql`insert into public.trip_instance (id, operator_id, service_date, kind, status, started_by, title)
                values (${id}, ${OPERATOR}, '2027-03-01', 'live', 'planned', 'driver', '{"en": "Trip end test"}')`;
    }
    for (const id of EDITORS) {
      await sql`insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values (${id}, ${`${id}@example.test`}, false, '{}')`;
      await sql`insert into public.staff_role (operator_id, user_id, role) values (${OPERATOR}, ${id}, 'editor')`;
    }
  });
  after(async () => {
    await cleanup();
    await store.close();
  });

  it('notifies when a trip is cancelled, not when the engine starts or completes one', async () => {
    let notified = 0;
    const unlisten = await store.listenTripEnds(() => { notified++; }, () => undefined);
    try {
      const [a, b] = TRIPS as [string, string];
      await sql`update public.trip_instance set status = 'active', started_at = now() where id = ${b}`;
      await sql`update public.trip_instance set status = 'completed', ended_at = now() where id = ${b}`;
      await settle(() => false);
      assert.equal(notified, 0, 'engine writes: no notification');

      await sql`update public.trip_instance set status = 'cancelled' where id = ${a}`;
      await settle(() => notified > 0);
      assert.equal(notified, 1);
    } finally {
      await unlisten();
    }
  });

  it('two people cancel at the same moment: one does, the other hears that it is over', async () => {
    const [one, two] = EDITORS as [string, string];
    const trip = TRIPS[2] as string;
    const [a, b] = await overlap((tx) => cancelPlanned(tx, one, trip), (tx) => cancelPlanned(tx, two, trip));
    assert.deepEqual(a, { status: 'cancelled' });
    assert.deepEqual(b, { status: 'already_ended', trip_status: 'cancelled' });
    const [row] = await sql`select status, ended_by, ended_at is not null as ended from public.trip_instance where id = ${trip}`;
    assert.deepEqual({ ...row }, { status: 'cancelled', ended_by: one, ended: true });
  });

  it('the bus starts at the same moment: the trip keeps running', async () => {
    const trip = TRIPS[3] as string;
    const [, b] = await overlap(
      (tx) => tx`update public.trip_instance set status = 'active', started_at = now() where id = ${trip}`,
      (tx) => cancelPlanned(tx, EDITORS[0] as string, trip),
    );
    assert.deepEqual(b, { status: 'already_started', trip_status: 'active' });
    const [row] = await sql`select status, ended_by, ended_at from public.trip_instance where id = ${trip}`;
    assert.deepEqual({ ...row }, { status: 'active', ended_by: null, ended_at: null });
  });
});
