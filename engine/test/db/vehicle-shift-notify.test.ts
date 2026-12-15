/**
 * Vehicle, crew and planned end changes notify buspilot_shift (server#249,
 * migration 20270128130000_vehicle_shift_notify.sql) against the local
 * Supabase database (`npx supabase db reset` first), so the engine's shift
 * reload no longer needs a 30 s timer. Creates its own vehicle, planned
 * shift and user on the demo operator and removes them (shift and crew go
 * by cascade).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const VEHICLE = 'c2490000-0000-4000-8000-000000000001';
const PLAN = 'c2490000-0000-4000-8000-000000000002';
const USER = 'c2490000-0000-4000-8000-000000000003';

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
let notified = 0;
let unlisten: (() => Promise<void>) | null = null;

async function cleanup(): Promise<void> {
  await sql`delete from public.vehicle where id = ${VEHICLE}`;
  await sql`delete from public.planned_shift where id = ${PLAN}`;
  await sql`delete from auth.users where id = ${USER}`;
}

/** Notifications since the last call, after those of the last commit arrived. */
async function received(): Promise<number> {
  await new Promise((r) => setTimeout(r, 300));
  const n = notified;
  notified = 0;
  return n;
}

describe('buspilot_shift on vehicle, crew and planned end changes', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, email, is_anonymous) values (${USER}, 'vehicle-notify-db-test@example.test', false)`;
    unlisten = await store.listenShiftChanges(() => { notified++; }, () => undefined);
    await received();
  });

  after(async () => {
    await unlisten?.();
    await cleanup();
    await store.close();
  });

  it('notifies what the shift reload reads of a vehicle, nothing else', async () => {
    await sql`insert into public.vehicle (id, operator_id, name) values (${VEHICLE}, ${OPERATOR}, 'Notify test bus')`;
    assert.equal(await received(), 1, 'a new active vehicle');

    await sql`update public.vehicle set name = 'Notify test bus 2', capacity = 30 where id = ${VEHICLE}`;
    await sql`update public.vehicle set sign_in_required = sign_in_required where id = ${VEHICLE}`;
    assert.equal(await received(), 0, 'name, capacity or the same value: nothing');

    await sql`update public.vehicle set traccar_device_id = 'NOTIFY-TEST-1' where id = ${VEHICLE}`;
    assert.equal(await received(), 1, 'its device');
    await sql`update public.vehicle set sign_in_required = not sign_in_required where id = ${VEHICLE}`;
    assert.equal(await received(), 1, 'the sign-in switch');
    await sql.begin(async (tx) => {
      await tx`update public.vehicle set active = false where id = ${VEHICLE}`;
      await tx`update public.vehicle set active = true where id = ${VEHICLE}`;
    });
    assert.equal(await received(), 1, 'deactivated and activated in one transaction: once');
  });

  it('notifies crew changes and a changed planned end', async () => {
    await sql`
      insert into public.planned_shift (id, operator_id, service_date, vehicle_id, starts_at, ends_at)
      values (${PLAN}, ${OPERATOR}, '2027-03-01', ${VEHICLE}, '2027-02-28T22:00:00Z', '2027-03-01T02:00:00Z')`;
    assert.equal(await received(), 0, 'a planned shift: nothing (no open shift yet)');
    const [shift] = await sql<{ id: string }[]>`
      insert into public.shift (operator_id, vehicle_id, vehicle_name, planned_shift_id, tracking_device_id, started_at, started_by)
      values (${OPERATOR}, ${VEHICLE}, 'Notify test bus', ${PLAN}, 'NOTIFY-TEST-PHONE', '2027-02-28T22:05:00Z', ${USER})
      returning id`;
    assert.ok(shift);
    await received();

    await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at)
              values (${OPERATOR}, ${shift.id}, ${USER}, 'driver', true, '2027-02-28T22:05:00Z')`;
    assert.equal(await received(), 1, 'a crew member joins');
    await sql`update public.shift_crew set tracking = false where shift_id = ${shift.id}`;
    assert.equal(await received(), 0, 'tracking alone: nothing');
    await sql`update public.shift_crew set left_at = '2027-02-28T23:00:00Z' where shift_id = ${shift.id}`;
    assert.equal(await received(), 1, 'a crew member leaves');

    await sql`update public.planned_shift set note = 'n' where id = ${PLAN}`;
    assert.equal(await received(), 0, 'a note: nothing');
    await sql`update public.planned_shift set ends_at = '2027-03-01T03:00:00Z' where id = ${PLAN}`;
    assert.equal(await received(), 1, 'the planned end');
  });

  it('notifies a deleted active vehicle', async () => {
    await sql`delete from public.vehicle where id = ${VEHICLE}`;
    assert.ok(await received() >= 1);
  });
});
