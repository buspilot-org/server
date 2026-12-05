/**
 * Plan limits in the engine's writes (server#182): a trip start the
 * operator's plan has no day left for is not written, and the trip is not
 * claimed either. Needs `supabase start` (or DATABASE_URL). Creates its own
 * operator, vehicle and live trip on 2027-03-01, turns limits on only for
 * the test and removes everything afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Writes } from '../../src/core/types.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'e1820000-0000-4000-8000-00000000ee01';
const VEHICLE = 'e1820000-0000-4000-8000-00000000ee02';
const TRIP = 'e1820000-0000-4000-8000-00000000ee03';
const START = new Date('2027-02-28T23:00:00Z'); // 08:00 JST on 2027-03-01

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;

function start(): Writes {
  return {
    vehicleId: VEHICLE,
    release: null,
    vehicleState: null,
    trip: {
      id: TRIP, status: 'active', vehicleId: VEHICLE, startedBy: 'driver', progressM: 10, progressAt: START,
      lastConfirmedStopSequence: null, offRouteSince: null, startedAt: START, endedAt: null,
    },
    tripStarting: true,
    stopEvents: [],
    etas: [],
  };
}

async function trip(): Promise<{ status: string; vehicle_id: string | null; started_at: Date | null }> {
  const [row] = await sql<{ status: string; vehicle_id: string | null; started_at: Date | null }[]>`
    select status::text as status, vehicle_id, started_at from public.trip_instance where id = ${TRIP}`;
  assert.ok(row);
  return row;
}

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OPERATOR}`;
}

describe('plan limits in PgStore.persist', () => {
  let enforcedBefore = false;

  before(async () => {
    await cleanup();
    const [s] = await sql<{ enforce_limits: boolean }[]>`select enforce_limits from private.billing_setting`;
    enforcedBefore = s?.enforce_limits ?? false;
    await sql`insert into public.operator (id, slug, name, timezone, plan)
              values (${OPERATOR}, 'plan-limits-engine', '{"en": "Plan limits"}', 'Asia/Tokyo', 'free')`;
    await sql`insert into public.vehicle (id, operator_id, name) values (${VEHICLE}, ${OPERATOR}, 'Bus')`;
    // An "any vehicle" live trip: a refused start must not claim it.
    await sql`insert into public.trip_instance (id, operator_id, service_date, kind, title)
              values (${TRIP}, ${OPERATOR}, '2027-03-01', 'live', '{"en": "Trip"}')`;
    await sql`insert into public.operator_entitlement_override (operator_id, key, value, reason)
              values (${OPERATOR}, 'active_days_per_month', '0', 'test')`;
    await sql`update private.billing_setting set enforce_limits = true`;
  });

  after(async () => {
    await sql`update private.billing_setting set enforce_limits = ${enforcedBefore}`;
    await cleanup();
    await store.close();
  });

  it('does not start or claim a trip when the plan has no day left', async () => {
    const res = await store.persist(start());
    assert.equal(res.planLimited, true);
    assert.equal(res.tripApplied, false);
    const row = await trip();
    assert.equal(row.status, 'planned');
    assert.equal(row.vehicle_id, null);
    assert.equal(row.started_at, null);
  });

  it('starts it once the plan allows a day', async () => {
    await sql`update public.operator_entitlement_override set value = '1'
               where operator_id = ${OPERATOR} and key = 'active_days_per_month'`;
    const res = await store.persist(start());
    assert.equal(res.planLimited, undefined);
    assert.equal(res.tripApplied, true);
    const row = await trip();
    assert.equal(row.status, 'active');
    assert.equal(row.vehicle_id, VEHICLE);
  });
});
