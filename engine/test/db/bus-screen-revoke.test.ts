/**
 * A bus screen revoked during a shift (server#274, migration
 * 20270130100000_bus_screen_revoke_tracking.sql) against the local Supabase
 * database (`npx supabase db reset` first): revoke_bus_screen clears the
 * open shift's tracking device and notifies buspilot_shift, so the shift
 * reload no longer routes the screen's device ID, while the shift stays
 * open. Creates its own users, vehicle and screen on the demo operator and
 * removes them with the shift.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildRouting, resolveDevice } from '../../src/core/shifts.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const VEHICLE = 'c2740000-0000-4000-8000-000000000001';
const EDITOR = 'c2740000-0000-4000-8000-000000000002';
const DRIVER = 'c2740000-0000-4000-8000-000000000003';
const SCREEN_USER = 'c2740000-0000-4000-8000-000000000004';

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
let notified = 0;
let unlisten: (() => Promise<void>) | null = null;

async function cleanup(): Promise<void> {
  await sql`delete from public.shift where vehicle_id = ${VEHICLE}`;
  await sql`delete from public.vehicle where id = ${VEHICLE}`;
  await sql`delete from auth.users where id in (${EDITOR}, ${DRIVER}, ${SCREEN_USER})`;
}

/** Notifications since the last call, after those of the last commit arrived. */
async function received(): Promise<number> {
  await new Promise((r) => setTimeout(r, 300));
  const n = notified;
  notified = 0;
  return n;
}

describe('revoke_bus_screen during a shift', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, email, is_anonymous) values
      (${EDITOR}, 'revoke-editor-db-test@example.test', false),
      (${DRIVER}, 'revoke-driver-db-test@example.test', false),
      (${SCREEN_USER}, 'revoke-db-test@bus-screen.buspilot.invalid', false)`;
    await sql`insert into public.staff_role (operator_id, user_id, role) values
      (${OPERATOR}, ${EDITOR}, 'editor'), (${OPERATOR}, ${DRIVER}, 'driver')`;
    await sql`insert into public.vehicle (id, operator_id, name, sign_in_required) values (${VEHICLE}, ${OPERATOR}, 'Revoke test bus', true)`;
    unlisten = await store.listenShiftChanges(() => { notified++; }, () => undefined);
    await received();
  });

  after(async () => {
    await unlisten?.();
    await cleanup();
    await store.close();
  });

  it('stops routing the screen\'s device at once; the shift stays open', async () => {
    const [attached] = await sql<{ device_id: string }[]>`
      select public.attach_bus_screen(${SCREEN_USER}, ${VEHICLE}, ${EDITOR}) ->> 'device_id' as device_id`;
    assert.ok(attached);
    const device = attached.device_id;
    const [shift] = await sql<{ id: string }[]>`
      insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, bus_screen)
      values (${OPERATOR}, ${VEHICLE}, 'Revoke test bus', ${device}, ${DRIVER}, true)
      returning id`;
    assert.ok(shift);
    await received();

    const vehicle = { id: VEHICLE, operatorId: OPERATOR, deviceId: null, signInRequired: true };
    const routing = async () => buildRouting([vehicle], (await store.loadShifts()).filter((r) => r.vehicleId === VEHICLE));
    assert.equal(resolveDevice(await routing(), device).kind, 'shift', 'the screen tracks');

    const [res] = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: EDITOR, role: 'authenticated' })}, true)`;
      return tx<{ status: string }[]>`select public.revoke_bus_screen(${VEHICLE}) ->> 'status' as status`;
    });
    assert.equal(res?.status, 'revoked');
    assert.ok(await received() >= 1, 'the shift reload is notified');

    const rows = (await store.loadShifts()).filter((r) => r.vehicleId === VEHICLE);
    assert.deepEqual(rows.map((r) => [r.id, r.deviceId]), [[shift.id, null]], 'the shift is still open, without a device');
    assert.equal(resolveDevice(await routing(), device).kind, 'none', 'positions with the screen\'s ID are dropped');
  });
});
