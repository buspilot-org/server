/**
 * Shifts against the local Supabase database (`npx supabase db reset`
 * first): the snapshot's vehicles and open shifts, the automatic end and
 * the change notification. Creates its own vehicle on the demo operator and
 * removes it afterwards (shifts and crew go by cascade).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const DEMO_BUS = 'd0000000-0000-4000-8000-000000000701';
const VEHICLE = 'd0000000-0000-4000-8000-0000000007f1';
const PLAN = 'd0000000-0000-4000-8000-0000000007f2';
const USER = 'd0000000-0000-4000-8000-0000000007f3';
/** More crew for the crew key (#330): ids after USER, so the key's order shows. */
const ASSISTANT = 'd0000000-0000-4000-8000-0000000007f4';
const LEFT = 'd0000000-0000-4000-8000-0000000007f5';
const PHONE = 'PHONE-DB-TEST-0000000';

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;

async function cleanup(): Promise<void> {
  await sql`delete from public.vehicle where id = ${VEHICLE}`;
  await sql`delete from public.planned_shift where id = ${PLAN}`;
  await sql`delete from auth.users where id in ${sql([USER, ASSISTANT, LEFT])}`;
}

describe('PgStore: shifts', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, email, is_anonymous) values (${USER}, 'shift-db-test@example.test', false)`;
    await sql`insert into auth.users (id, email, is_anonymous) values (${ASSISTANT}, 'shift-db-test-2@example.test', false)`;
    await sql`insert into auth.users (id, email, is_anonymous) values (${LEFT}, 'shift-db-test-3@example.test', false)`;
    await sql`insert into public.vehicle (id, operator_id, name) values (${VEHICLE}, ${OPERATOR}, 'Shift test bus')`;
    await sql`
      insert into public.planned_shift (id, operator_id, service_date, vehicle_id, starts_at, ends_at)
      values (${PLAN}, ${OPERATOR}, '2027-03-01', ${VEHICLE}, '2027-02-28T22:00:00Z', '2027-03-01T02:00:00Z')`;
  });
  after(async () => {
    await cleanup();
    await store.close();
  });

  it('loads every active vehicle with its sign-in setting, and the operator\'s shift settings', async () => {
    const snap = await store.loadSnapshot(new Date('2027-03-01T00:00:00Z'));
    const demo = snap.vehicles.find((v) => v.id === DEMO_BUS);
    assert.equal(demo?.deviceId, '23273424');
    assert.equal(demo.signInRequired, false, 'the demo bus keeps its own device (seed)');
    const own = snap.vehicles.find((v) => v.id === VEHICLE);
    assert.equal(own?.deviceId, null);
    assert.equal(own.signInRequired, true, 'new vehicles require sign-in');
    const op = snap.operators.find((o) => o.id === OPERATOR);
    assert.equal(op?.shiftEndMarginS, 30 * 60);
    assert.equal(op.shiftIdleEndS, 120 * 60);
  });

  it('loads every active vehicle\'s own device for the shift reload', async () => {
    const devices = await store.loadVehicleDevices();
    assert.deepEqual(devices.find((d) => d.id === DEMO_BUS), { id: DEMO_BUS, deviceId: '23273424', signInRequired: false });
    assert.deepEqual(devices.find((d) => d.id === VEHICLE), { id: VEHICLE, deviceId: null, signInRequired: true });
    const [row] = await sql<{ n: number }[]>`select count(*)::int as n from public.vehicle where active`;
    assert.equal(devices.length, row?.n);
  });

  it('notifies on shift changes, loads open shifts with the planned end, and ends them once', async () => {
    let notified = 0;
    const unlisten = await store.listenShiftChanges(() => { notified++; }, () => undefined);
    try {
      const [shift] = await sql<{ id: string }[]>`
        insert into public.shift (operator_id, vehicle_id, vehicle_name, planned_shift_id, tracking_device_id, started_at, started_by)
        values (${OPERATOR}, ${VEHICLE}, 'Shift test bus', ${PLAN}, ${PHONE}, '2027-02-28T22:05:00Z', ${USER})
        returning id`;
      assert.ok(shift);
      await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at)
                values (${OPERATOR}, ${shift.id}, ${USER}, 'driver', true, '2027-02-28T22:05:00Z')`;

      const open = (await store.loadShifts()).find((s) => s.id === shift.id);
      assert.deepEqual(open, {
        id: shift.id, operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE,
        startedAt: new Date('2027-02-28T22:05:00Z'), plannedEndAt: new Date('2027-03-01T02:00:00Z'), vehicleActive: true,
        // Who is on the shift (user, role, tracking; server#286).
        crewKey: `${USER}:driver:true`,
      });
      assert.ok((await store.loadSnapshot(new Date('2027-03-01T00:00:00Z'))).shifts.some((s) => s.id === shift.id));

      const at = new Date('2027-03-01T03:00:00Z');
      assert.equal(await store.endShift(shift.id, at), true);
      assert.equal(await store.endShift(shift.id, at), false, 'idempotent');
      const [row] = await sql<{ ended_at: Date; ended_how: string; left_at: Date }[]>`
        select s.ended_at, s.ended_how::text as ended_how, c.left_at
          from public.shift s join public.shift_crew c on c.shift_id = s.id
         where s.id = ${shift.id}`;
      assert.deepEqual(row, { ended_at: at, ended_how: 'automatic', left_at: at });
      assert.equal((await store.loadShifts()).some((s) => s.id === shift.id), false);
      // Its phone's late positions still count (server#348).
      assert.deepEqual((await store.loadEndedShifts()).find((s) => s.id === shift.id), {
        id: shift.id, operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE, startedAt: new Date('2027-02-28T22:05:00Z'), endedAt: at,
      });
      await sql`update public.shift set started_at = now() - interval '3 days', ended_at = now() - interval '25 hours' where id = ${shift.id}`;
      assert.equal((await store.loadEndedShifts()).some((s) => s.id === shift.id), false, 'not after a day');
      // A bus screen revoked or replaced since: its ID no longer tracks (server#274).
      const revoked = `bps-${'0'.repeat(31)}9`;
      await sql`update public.shift set tracking_device_id = ${revoked}, started_at = now() - interval '3 hours', ended_at = now() - interval '1 hour' where id = ${shift.id}`;
      assert.equal((await store.loadEndedShifts()).some((s) => s.id === shift.id), false, 'not a revoked bus screen');

      for (let i = 0; i < 50 && notified < 2; i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(notified >= 2, `notified ${notified} times`);
    } finally {
      await unlisten();
    }
  });

  it('builds the crew key from members who have not left, as user:role:tracking, ordered by user id (#330)', async () => {
    const [shift] = await sql<{ id: string }[]>`
      insert into public.shift (operator_id, vehicle_id, vehicle_name, planned_shift_id, tracking_device_id, started_at, started_by)
      values (${OPERATOR}, ${VEHICLE}, 'Shift test bus', ${PLAN}, ${PHONE}, '2027-02-28T22:05:00Z', ${USER})
      returning id`;
    assert.ok(shift);
    try {
      // Inserted last user first: the key's order comes from the query, not the rows.
      await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at)
                values (${OPERATOR}, ${shift.id}, ${LEFT}, 'assistant', false, '2027-02-28T22:05:00Z', '2027-02-28T23:00:00Z')`;
      await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at)
                values (${OPERATOR}, ${shift.id}, ${ASSISTANT}, 'assistant', false, '2027-02-28T22:10:00Z')`;
      await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at)
                values (${OPERATOR}, ${shift.id}, ${USER}, 'driver', true, '2027-02-28T22:05:00Z')`;
      const open = (await store.loadShifts()).find((s) => s.id === shift.id);
      assert.equal(open?.crewKey, `${USER}:driver:true,${ASSISTANT}:assistant:false`);
    } finally {
      await store.endShift(shift.id, new Date('2027-03-01T03:00:00Z'));
    }
  });
});
