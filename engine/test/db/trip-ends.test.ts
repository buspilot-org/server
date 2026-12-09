/**
 * Trip ends against the local Supabase database (`npx supabase db reset`
 * first): a trip cancelled in Office or ended early by the crew notifies the
 * engine at once (LISTEN buspilot_trip_ended, server#237); the engine's own
 * status writes do not. Creates its own live trip on the demo operator and
 * removes it afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const TRIPS = ['d0000000-0000-4000-8000-0000000007e1', 'd0000000-0000-4000-8000-0000000007e2'];

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;

async function cleanup(): Promise<void> {
  await sql`delete from public.trip_instance where id = any(${TRIPS}::uuid[])`;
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
});
