/**
 * Whose phone health is kept, and for which bus (server#35,
 * PgStore.keepPhoneHealth) against the local Supabase database. Creates its
 * own vehicles, users and shifts on the demo operator and removes them afterwards.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';
import type { PhoneHealthEvent } from '../../src/store/store.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const BUS_A = 'd0000000-0000-4000-8000-0000000009f1';
const BUS_B = 'd0000000-0000-4000-8000-0000000009f2';
const DRIVER = 'd0000000-0000-4000-8000-0000000009e1';
const ASSISTANT = 'd0000000-0000-4000-8000-0000000009e2';
const OTHER = 'd0000000-0000-4000-8000-0000000009e3';
const USERS = [DRIVER, ASSISTANT, OTHER];
const PHONE = 'bpv-0123456789abcdef0123456789abc9f1';

const store = new PgStore(DATABASE_URL, { max: 2 });
const sql = store.sql;
const ago = (min: number): Date => new Date(Date.now() - min * 60_000);
const event = (at: Date, level = 50): PhoneHealthEvent => ({
  id: randomUUID(), at, payload: { battery: { level, charging: false, source: 'none', health: 'good' }, warnings: [] },
});
const stored = async (): Promise<{ vehicle_id: string; id: string }[]> =>
  [...await sql<{ vehicle_id: string; id: string }[]>`select vehicle_id, id from public.vehicle_event where vehicle_id in ${sql([BUS_A, BUS_B])} order by occurred_at`];

/** A shift on bus A by the driver, with the assistant on it. */
async function shift(o: { start: Date; end?: Date; busScreen?: boolean }): Promise<string> {
  const [s] = await sql<{ id: string }[]>`
    insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, started_at, ended_at, ended_how, bus_screen)
    values (${OPERATOR}, ${BUS_A}, 'A', ${PHONE}, ${DRIVER}, ${o.start}, ${o.end ?? null}, ${o.end ? 'by_hand' : null}, ${o.busScreen ?? false}) returning id`;
  assert.ok(s);
  await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at) values
    (${OPERATOR}, ${s.id}, ${DRIVER}, 'driver', true, ${o.start}, ${o.end ?? null}),
    (${OPERATOR}, ${s.id}, ${ASSISTANT}, 'assistant', false, ${o.start}, ${o.end ?? null})`;
  return s.id;
}

async function cleanup(): Promise<void> {
  await sql`delete from public.shift where vehicle_id in ${sql([BUS_A, BUS_B])}`;
  await sql`delete from public.vehicle where id in ${sql([BUS_A, BUS_B])}`;
  await sql`delete from auth.users where id in ${sql(USERS)}`;
}

describe('PgStore: phone health', () => {
  before(async () => {
    await cleanup();
    for (const [i, id] of USERS.entries()) await sql`insert into auth.users (id, email, is_anonymous) values (${id}, ${`health-db-${String(i)}@example.test`}, false)`;
    await sql`insert into public.vehicle (id, operator_id, name) values (${BUS_A}, ${OPERATOR}, 'Health A'), (${BUS_B}, ${OPERATOR}, 'Health B')`;
  });
  beforeEach(async () => {
    await sql`delete from public.vehicle_event where vehicle_id in ${sql([BUS_A, BUS_B])}`;
    await sql`delete from public.shift where vehicle_id in ${sql([BUS_A, BUS_B])}`;
    await sql`delete from public.staff_role where user_id in ${sql(USERS)}`;
    await sql`insert into public.staff_role (operator_id, user_id, role) values (${OPERATOR}, ${DRIVER}, 'driver'), (${OPERATOR}, ${ASSISTANT}, 'driver'), (${OPERATOR}, ${OTHER}, 'driver')`;
  });
  after(async () => {
    await cleanup();
    await store.close();
  });

  it('files the driver\'s events under the bus of the open shift, once', async () => {
    await shift({ start: ago(60) });
    const e = event(ago(5), 17);
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [e]), 1);
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [e]), 0, 'sent again');
    const [row] = await sql`select vehicle_id, operator_id, type, occurred_at, payload from public.vehicle_event where id = ${e.id}`;
    assert.deepEqual({ ...row }, { vehicle_id: BUS_A, operator_id: OPERATOR, type: 'device_health', occurred_at: e.at, payload: e.payload });
  });

  it('takes nothing from an assistant, another member of staff, or with another device', async () => {
    await shift({ start: ago(60) });
    for (const [user, device] of [[ASSISTANT, PHONE], [OTHER, PHONE], [DRIVER, 'bpv-0123456789abcdef0123456789abc9f2'], ['not-a-uuid', PHONE]] as const) {
      assert.equal(await store.keepPhoneHealth(user, device, [event(ago(5))]), 0);
    }
    assert.deepEqual(await stored(), []);
  });

  it('leaves out events from before the shift', async () => {
    await shift({ start: ago(60) });
    const good = event(ago(1));
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(ago(63)), good]), 1);
    assert.deepEqual((await stored()).map((r) => r.id), [good.id]);
  });

  it('takes the first reading, made with the start by the phone\'s clock', async () => {
    await shift({ start: ago(60) });
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(new Date(ago(60).getTime() - 40_000))]), 1);
    assert.deepEqual((await stored()).map((r) => r.vehicle_id), [BUS_A]);
  });

  it('an event twice in one batch is stored once; a takeover ends what counts', async () => {
    const id = await shift({ start: ago(60) });
    const e = event(ago(20));
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [e, e]), 1);
    await sql`update public.shift set ended_at = ${ago(10)}, ended_how = 'takeover' where id = ${id}`;
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(ago(5)), event(ago(15))]), 1);
  });

  it('after the shift went on with another phone, only that one counts', async () => {
    const id = await shift({ start: ago(60) });
    await sql`update public.shift set tracking_device_id = 'bpv-0123456789abcdef0123456789abc9f3' where id = ${id}`;
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(ago(5))]), 0);
  });

  it('after "Change bus", each event goes to the bus the shift was on then', async () => {
    const id = await shift({ start: ago(60) });
    await sql`insert into public.shift_vehicle_change (operator_id, shift_id, from_vehicle_id, from_vehicle_name, to_vehicle_id, to_vehicle_name, changed_at)
              values (${OPERATOR}, ${id}, ${BUS_A}, 'A', ${BUS_B}, 'B', ${ago(30)})`;
    await sql`update public.shift set vehicle_id = ${BUS_B} where id = ${id}`;
    const [a, b] = [event(ago(40)), event(ago(10))];
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [b, a]), 2);
    assert.deepEqual(await stored(), [{ vehicle_id: BUS_A, id: a.id }, { vehicle_id: BUS_B, id: b.id }]);
  });

  it('takes what the phone kept without signal for a day after the shift, only from during the shift', async () => {
    await shift({ start: ago(300), end: ago(120) });
    const during = event(ago(200));
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [during, event(ago(60))]), 1);
    assert.deepEqual((await stored()).map((r) => r.id), [during.id]);
    await sql`delete from public.shift where vehicle_id = ${BUS_A}`;
    await shift({ start: ago(30 * 60), end: ago(25 * 60) });
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(ago(26 * 60))]), 0, 'ended more than a day ago');
  });

  it('takes nothing for a bus screen\'s shift, or from someone who left the staff', async () => {
    const id = await shift({ start: ago(60), busScreen: true });
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(ago(5))]), 0);
    await sql`update public.shift set bus_screen = false where id = ${id}`;
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(ago(5))]), 1);
    await sql`delete from public.staff_role where user_id = ${DRIVER}`;
    assert.equal(await store.keepPhoneHealth(DRIVER, PHONE, [event(ago(4))]), 0);
  });
});
