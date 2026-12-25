/**
 * Shifts against the local Supabase database (`npx supabase db reset`
 * first): the snapshot's vehicles and open shifts, the automatic end and
 * the change notification. Creates its own vehicle on the demo operator and
 * removes it afterwards (shifts and crew go by cascade).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildRouting, resolveDevice } from '../../src/core/shifts.ts';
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

/** Times in minutes before now. The clock is read once, so the same minutes give the same time throughout a test. */
function minutesAgo(): (m: number) => Date {
  const now = Date.now();
  return (m) => new Date(now - m * 60_000);
}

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
        startedAt: new Date('2027-02-28T22:05:00Z'), plannedEndAt: new Date('2027-03-01T02:00:00Z'), receivedAt: null, vehicleSince: null, vehicleActive: true,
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
        automatic: true, vehicleSince: null,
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

  it('moves the end of a shift the engine ended, never past the next shift or a driver\'s own end (server#374)', async () => {
    const ago = minutesAgo();
    const add = async (start: number, end: number, how: string, phone: string): Promise<string> => {
      const [r] = await sql<{ id: string }[]>`
        insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_at, ended_at, ended_how, started_by)
        values (${OPERATOR}, ${VEHICLE}, 'Shift test bus', ${phone}, ${ago(start)}, ${ago(end)}, ${how}, ${USER}) returning id`;
      assert.ok(r);
      return r.id;
    };
    await sql`delete from public.shift where vehicle_id = ${VEHICLE}`;
    const id = await add(300, 200, 'automatic', PHONE);
    await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at)
              values (${OPERATOR}, ${id}, ${USER}, 'driver', true, ${ago(300)}, ${ago(200)}),
                     (${OPERATOR}, ${id}, ${ASSISTANT}, 'assistant', false, ${ago(300)}, ${ago(250)})`;
    assert.deepEqual(await store.extendShift(id, ago(180)), ago(180));
    assert.equal(await store.extendShift(id, ago(190)), null, 'only later');
    const crew = await sql<{ left_at: Date }[]>`select left_at from public.shift_crew where shift_id = ${id} order by user_id`;
    assert.deepEqual(crew.map((c) => c.left_at), [ago(180), ago(250)], 'who left earlier stays so');
    const next = await add(150, 100, 'by_hand', 'PHONE-DB-TEST-0000001');
    assert.deepEqual(await store.extendShift(id, ago(120)), ago(150), 'up to the next shift on the bus');
    assert.equal(await store.extendShift(next, ago(50)), null, 'the driver ended that one');
    await sql`update public.shift set ended_how = 'by_hand' where id = ${id}`;
    assert.equal((await store.loadEndedShifts()).find((s) => s.id === id)?.automatic, false);
    await sql`delete from public.shift where id in ${sql([id, next])}`;
  });

  it('the end moves up to when another shift came to the bus, not by the bus it is on now (server#420)', async () => {
    const ago = minutesAgo();
    const OTHER_PHONE = 'PHONE-DB-TEST-0000001';
    const add = async (vehicle: string, start: number, end: number | null, how: string | null, phone: string | null): Promise<string> => {
      const [r] = await sql<{ id: string }[]>`
        insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_at, ended_at, ended_how, started_by)
        values (${OPERATOR}, ${vehicle}, 'Shift test bus', ${phone}, ${ago(start)}, ${end === null ? null : ago(end)}, ${how}, ${USER}) returning id`;
      assert.ok(r);
      return r.id;
    };
    const change = (id: string, from: string, to: string, at: number) => sql`
      insert into public.shift_vehicle_change (operator_id, shift_id, from_vehicle_id, from_vehicle_name, to_vehicle_id, to_vehicle_name, changed_at)
      values (${OPERATOR}, ${id}, ${from}, 'From', ${to}, 'To', ${ago(at)})`;
    /** The new end of a shift that ended by itself 200 minutes ago, with positions up to 100 minutes ago. */
    const moved = async (other: () => Promise<string>): Promise<{ min: number; left: [string, number, number][] }> => {
      const id = await add(VEHICLE, 300, 200, 'automatic', PHONE);
      const o = await other();
      const left = (await store.loadLeftBuses()).filter((l) => l.shiftId === o)
        .map((l): [string, number, number] => [l.vehicleId, (ago(0).getTime() - l.from.getTime()) / 60_000, (ago(0).getTime() - l.to.getTime()) / 60_000])
        .sort((a, b) => b[1] - a[1])
        .map(([v, f, t]): [string, number, number] => [v === VEHICLE ? 'this' : 'other', Math.round(f), Math.round(t)]);
      const end = await store.extendShift(id, ago(100));
      await sql`delete from public.shift where id in ${sql([id, o])}`;
      return { min: end === null ? 200 : Math.round((ago(0).getTime() - end.getTime()) / 60_000), left };
    };
    await sql`delete from public.shift where vehicle_id = ${VEHICLE}`;

    assert.deepEqual(await moved(async () => {
      const o = await add(DEMO_BUS, 180, null, null, null);
      await change(o, VEHICLE, DEMO_BUS, 150);
      return o;
    }), { min: 180, left: [['this', 180, 150]] }, 'it started on this bus and has left it');
    assert.deepEqual(await moved(async () => {
      const o = await add(VEHICLE, 180, null, null, OTHER_PHONE);
      await change(o, DEMO_BUS, VEHICLE, 150);
      return o;
    }), { min: 150, left: [['other', 180, 150]] }, 'it came to this bus later');
    assert.deepEqual(await moved(async () => {
      const o = await add(DEMO_BUS, 250, 120, 'by_hand', OTHER_PHONE);
      await change(o, DEMO_BUS, VEHICLE, 160);
      await change(o, VEHICLE, DEMO_BUS, 140);
      return o;
    }), { min: 160, left: [['other', 250, 160], ['this', 160, 140]] }, 'it started before the end, came and left');
    assert.deepEqual(await moved(async () => {
      const o = await add(DEMO_BUS, 180, null, null, OTHER_PHONE);
      await change(o, VEHICLE, DEMO_BUS, 175);
      return o;
    }), { min: 100, left: [['this', 180, 175]] }, 'the wrong bus for five minutes');
    assert.deepEqual(await moved(async () => {
      const o = await add(VEHICLE, 210, null, null, OTHER_PHONE);
      await change(o, VEHICLE, DEMO_BUS, 150);
      await change(o, DEMO_BUS, VEHICLE, 140);
      return o;
    }), { min: 200, left: [['this', 210, 150], ['other', 150, 140]] }, 'on the bus at the end, left and came back');
    assert.deepEqual(await moved(async () => {
      const o = await add(DEMO_BUS, 250, null, null, OTHER_PHONE);
      await change(o, VEHICLE, DEMO_BUS, 210);
      return o;
    }), { min: 100, left: [['this', 250, 210]] }, 'gone before the end');
    assert.deepEqual(await moved(() => add(VEHICLE, 180, 175, 'by_hand', OTHER_PHONE)), { min: 100, left: [] }, 'a shift of five minutes');
    assert.deepEqual(await moved(() => add(DEMO_BUS, 180, 120, 'by_hand', OTHER_PHONE)), { min: 100, left: [] }, 'never on this bus');
    assert.deepEqual(await moved(() => add(DEMO_BUS, 180, 178, 'by_hand', PHONE)), { min: 180, left: [] }, 'the same phone, however short');
    // An end sent later and dated before the change: the bus it was on until then.
    assert.deepEqual(await moved(async () => {
      const o = await add(DEMO_BUS, 180, 160, 'by_hand', OTHER_PHONE);
      await change(o, VEHICLE, DEMO_BUS, 150);
      return o;
    }), { min: 180, left: [['this', 180, 160]] }, 'ended before the change');
    // A change from days ago is not loaded.
    const old = await add(DEMO_BUS, 5000, 4000, 'by_hand', OTHER_PHONE);
    await change(old, VEHICLE, DEMO_BUS, 4500);
    assert.equal((await store.loadLeftBuses()).some((l) => l.shiftId === old), false);
    await sql`delete from public.shift where id = ${old}`;
  });

  it('a phone\'s positions go to the bus its shift was on at their time, as loaded (server#423)', async () => {
    const ago = minutesAgo();
    await sql`delete from public.shift where vehicle_id = ${VEHICLE}`;
    const [r] = await sql<{ id: string }[]>`
      insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_at, started_by)
      values (${OPERATOR}, ${VEHICLE}, 'Shift test bus', ${PHONE}, ${ago(200)}, ${USER}) returning id`;
    assert.ok(r);
    for (const [from, to, at] of [[VEHICLE, DEMO_BUS, 150], [DEMO_BUS, VEHICLE, 100]] as const) {
      await sql`
        insert into public.shift_vehicle_change (operator_id, shift_id, from_vehicle_id, from_vehicle_name, to_vehicle_id, to_vehicle_name, changed_at)
        values (${OPERATOR}, ${r.id}, ${from}, 'From', ${to}, 'To', ${ago(at)})`;
    }
    const buses = async (): Promise<string[]> => {
      const { vehicles } = await store.loadSnapshot(new Date());
      const ended = (await store.loadEndedShifts()).filter((e) => e.id === r.id);
      const open = (await store.loadShifts()).filter((e) => e.id === r.id);
      const routing = buildRouting(vehicles, open, ended, new Date(), await store.loadLeftBuses());
      return [210, 180, 120, 80].map((m) => {
        const x = resolveDevice(routing, PHONE, ago(m));
        return x.kind === 'none' ? 'none' : `${x.kind} ${x.vehicle.id === VEHICLE ? 'this' : x.vehicle.id === DEMO_BUS ? 'other' : '?'}`;
      });
    };
    assert.deepEqual(await buses(), ['none', 'left_bus this', 'left_bus other', 'shift this']);
    await sql`update public.shift set ended_at = ${ago(50)}, ended_how = 'by_hand' where id = ${r.id}`;
    assert.deepEqual(await buses(), ['none', 'left_bus this', 'left_bus other', 'ended_shift this']);
    await sql`delete from public.shift where id = ${r.id}`;
  });

  it('two open shifts on one bus: both are loaded, and each driver gets their own (vehicle-app#186)', async () => {
    const first = new Date(Date.now() - 3 * 3600_000);
    const ids: string[] = [];
    for (const [user, phone, offline] of [[USER, PHONE, false], [ASSISTANT, 'PHONE-DB-TEST-0000001', true]] as const) {
      const [r] = await sql<{ id: string }[]>`
        insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_at, started_by, started_offline)
        values (${OPERATOR}, ${VEHICLE}, 'Shift test bus', ${phone}, ${offline ? new Date(first.getTime() + 60_000) : first}, ${user}, ${offline}) returning id`;
      assert.ok(r);
      ids.push(r.id);
      await sql`insert into public.staff_role (operator_id, user_id, role) values (${OPERATOR}, ${user}, 'driver') on conflict do nothing`;
      await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking) values (${OPERATOR}, ${r.id}, ${user}, 'driver', true)`;
    }
    const open = (await store.loadShifts()).filter((s) => s.vehicleId === VEHICLE);
    assert.deepEqual(open.map((s) => s.id), ids);
    assert.equal(open[0]?.receivedAt, null);
    assert.ok(open[1]?.receivedAt && open[1].receivedAt > first, 'when the start arrived');
    // Changed onto this bus: since then.
    const changed = new Date(first.getTime() + 600_000);
    await sql`insert into public.shift_vehicle_change (operator_id, shift_id, from_vehicle_id, from_vehicle_name, to_vehicle_id, to_vehicle_name, changed_at)
              values (${OPERATOR}, ${ids[0] ?? ''}, ${DEMO_BUS}, 'Demo', ${VEHICLE}, 'Shift test bus', ${changed})`;
    assert.deepEqual((await store.loadShifts()).filter((s) => s.vehicleId === VEHICLE).map((s) => s.vehicleSince), [changed, null]);
    assert.equal((await store.vehicleAccess(USER, VEHICLE))?.openShiftId, ids[0]);
    assert.deepEqual(await store.vehicleAccess(ASSISTANT, VEHICLE), { operatorId: OPERATOR, openShiftId: ids[1], allowed: true });
    assert.equal((await store.vehicleAccess(LEFT, VEHICLE))?.openShiftId, ids[0], 'anyone else: the older one');
    await sql`delete from public.shift where id in ${sql(ids)}`;
    await sql`delete from public.staff_role where operator_id = ${OPERATOR} and user_id in ${sql([USER, ASSISTANT])}`;
  });

  it('keeps a late position only for a trip of this bus that is over (server#374)', async () => {
    const [ti] = await sql<{ id: string }[]>`
      insert into public.trip_instance (operator_id, service_date, kind, title, vehicle_id, status, started_at, ended_at)
      values (${OPERATOR}, '2027-03-01', 'live', '{"en": "Late test"}', ${VEHICLE}, 'completed', now() - interval '3 hours', now() - interval '2 hours') returning id`;
    assert.ok(ti);
    const p = {
      operatorId: OPERATOR, vehicleId: VEHICLE, fixTime: new Date(Date.now() - 3600_000), shiftId: null, deviceId: PHONE, phase: 'on_trip' as const,
      tripInstanceId: ti.id, lon: 135.19, lat: 34.69, speedKmh: 20, heading: null, accuracyM: 5,
    };
    const count = async (): Promise<number> => (await sql`select 1 from public.recent_position where vehicle_id = ${VEHICLE}`).length;
    await store.keepLatePosition(p);
    await store.keepLatePosition(p);
    assert.equal(await count(), 1, 'once');
    await store.keepLatePosition({ ...p, vehicleId: DEMO_BUS, fixTime: new Date(p.fixTime.getTime() + 1000) });
    assert.equal((await sql`select 1 from public.recent_position where trip_instance_id = ${ti.id}`).length, 1, 'not for another bus');
    await sql`delete from public.recent_position where trip_instance_id = ${ti.id}`;
    await sql`delete from public.trip_instance where id = ${ti.id}`;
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
