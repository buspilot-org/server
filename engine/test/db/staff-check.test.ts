/**
 * Who may ask for the system check (server#31, PgStore.vehicleAccess and
 * canEditOperator) against the local Supabase database. Creates its own
 * vehicles and users on the demo operator and removes them afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const VEHICLE = 'd0000000-0000-4000-8000-0000000008f1';
const VEHICLE_2 = 'd0000000-0000-4000-8000-0000000008f2';
const EDITOR = 'd0000000-0000-4000-8000-0000000008e1';
const DRIVER = 'd0000000-0000-4000-8000-0000000008e2';
const ASSISTANT = 'd0000000-0000-4000-8000-0000000008e3';
const SET_DRIVER = 'd0000000-0000-4000-8000-0000000008e4';
const NOBODY = 'd0000000-0000-4000-8000-0000000008e5';
const USERS = [EDITOR, DRIVER, ASSISTANT, SET_DRIVER, NOBODY];

const store = new PgStore(DATABASE_URL, { max: 2 });
const sql = store.sql;

async function cleanup(): Promise<void> {
  await sql`delete from public.vehicle where id in ${sql([VEHICLE, VEHICLE_2])}`;
  await sql`delete from auth.users where id in ${sql(USERS)}`;
}

describe('PgStore: system check access', () => {
  let shiftId = '';

  before(async () => {
    await cleanup();
    for (const [i, id] of USERS.entries()) {
      await sql`insert into auth.users (id, email, is_anonymous) values (${id}, ${`check-db-${String(i)}@example.test`}, false)`;
    }
    await sql`insert into public.staff_role (operator_id, user_id, role) values
      (${OPERATOR}, ${EDITOR}, 'editor'), (${OPERATOR}, ${DRIVER}, 'driver'),
      (${OPERATOR}, ${ASSISTANT}, 'driver'), (${OPERATOR}, ${SET_DRIVER}, 'driver')`;
    await sql`insert into public.vehicle (id, operator_id, name) values (${VEHICLE}, ${OPERATOR}, 'Check bus'), (${VEHICLE_2}, ${OPERATOR}, 'Check bus 2')`;
    await sql`insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values (${OPERATOR}, ${SET_DRIVER}, ${VEHICLE_2})`;
    const [shift] = await sql<{ id: string }[]>`
      insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by)
      values (${OPERATOR}, ${VEHICLE}, 'Check bus', 'bpv-0123456789abcdef0123456789abc0f1', ${DRIVER}) returning id`;
    assert.ok(shift);
    shiftId = shift.id;
    await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking) values
      (${OPERATOR}, ${shiftId}, ${DRIVER}, 'driver', true), (${OPERATOR}, ${shiftId}, ${ASSISTANT}, 'assistant', false)`;
  });
  after(async () => {
    await cleanup();
    await store.close();
  });

  it('the crew of the open shift, editors and drivers set for the vehicle may check it; others may not', async () => {
    assert.deepEqual(await store.vehicleAccess(DRIVER, VEHICLE), { operatorId: OPERATOR, openShiftId: shiftId, allowed: true });
    assert.equal((await store.vehicleAccess(ASSISTANT, VEHICLE))?.allowed, true);
    assert.equal((await store.vehicleAccess(EDITOR, VEHICLE))?.allowed, true);
    assert.equal((await store.vehicleAccess(SET_DRIVER, VEHICLE))?.allowed, false, 'not set for this vehicle, not on its shift');
    assert.deepEqual(await store.vehicleAccess(SET_DRIVER, VEHICLE_2), { operatorId: OPERATOR, openShiftId: null, allowed: true });
    assert.equal((await store.vehicleAccess(NOBODY, VEHICLE))?.allowed, false);
  });

  it('a crew member who left may no longer check; an unknown vehicle or a malformed ID is null', async () => {
    await sql`update public.shift_crew set left_at = now() where shift_id = ${shiftId} and user_id = ${ASSISTANT}`;
    assert.equal((await store.vehicleAccess(ASSISTANT, VEHICLE))?.allowed, false);
    assert.equal(await store.vehicleAccess(EDITOR, 'd0000000-0000-4000-8000-0000000008ff'), null);
    assert.equal(await store.vehicleAccess(EDITOR, 'not-a-uuid'), null);
  });

  it('operator status: owners and editors only', async () => {
    assert.equal(await store.canEditOperator(EDITOR, OPERATOR), true);
    assert.equal(await store.canEditOperator(DRIVER, OPERATOR), false);
    assert.equal(await store.canEditOperator(NOBODY, OPERATOR), false);
    assert.equal(await store.canEditOperator(EDITOR, 'x'), false);
  });
});
