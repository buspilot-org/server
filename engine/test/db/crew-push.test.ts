/**
 * Pushes about notices from the office (server#425) against the local
 * Supabase database: claimed once by two engines, nothing during a shift,
 * retries, an invalid target, and the notification that wakes the engine.
 * A fake FCM. Removes everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CrewPusher } from '../../src/alerts/crew.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock, FakeSender } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'c4e50000-0000-4000-8000-000000000001';
const VEHICLE = 'c4e50000-0000-4000-8000-000000000002';
const SHIFT = 'c4e50000-0000-4000-8000-000000000003';
const OFFICE = 'c4e50000-0000-4000-8000-0000000000a0';
const JA = 'c4e50000-0000-4000-8000-0000000000a1';
const EN = 'c4e50000-0000-4000-8000-0000000000a2';
const USERS = [OFFICE, JA, EN];
/** One Auth session each, its id made from the user's. */
const session = (user: string): string => user.replace('c4e50000', 'c4e5000f');

const a = new PgStore(DATABASE_URL, { max: 2 });
const b = new PgStore(DATABASE_URL, { max: 2 });
const sql = a.sql;

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OPERATOR}`;
  await sql`delete from auth.users where id = any(${USERS}::uuid[])`;
}
async function notice(user: string | null = null): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into public.crew_notice (operator_id, user_id, body, created_by)
    values (${OPERATOR}, ${user}, 'Aki is not coming today', ${OFFICE}) returning id`;
  assert.ok(row);
  return row.id;
}
const results = async (id: string): Promise<string[]> =>
  (await sql<{ result: string }[]>`select result from private.crew_notice_push where notice_id = ${id} order by session_id`).map((r) => r.result);
const pusher = (store: PgStore, sender: FakeSender): CrewPusher => new CrewPusher({ store, sender, log: silentLogger });

describe('crew pushes against the database', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id) select unnest(${USERS}::uuid[])`;
    await sql`insert into auth.sessions (id, user_id, created_at, updated_at) select s, u, now(), now() from unnest(${USERS.map(session)}::uuid[], ${USERS}::uuid[]) x(s, u)`;
    await sql`insert into public.operator (id, slug, name) values (${OPERATOR}, ${`crew-push-${crypto.randomUUID().slice(0, 8)}`}, '{"en": "Crew push test"}')`;
    await sql`insert into public.vehicle (id, operator_id, name) values (${VEHICLE}, ${OPERATOR}, 'Bus 1')`;
    await sql`insert into public.staff_role (operator_id, user_id, role) values
      (${OPERATOR}, ${OFFICE}, 'owner'), (${OPERATOR}, ${JA}, 'driver'), (${OPERATOR}, ${EN}, 'driver')`;
    await sql`insert into private.crew_push_token (session_id, user_id, operator_id, token, language) values
      (${session(OFFICE)}, ${OFFICE}, ${OPERATOR}, 'crew-office', 'ja'),
      (${session(JA)}, ${JA}, ${OPERATOR}, 'crew-ja', 'ja'), (${session(EN)}, ${EN}, ${OPERATOR}, 'crew-en', 'en')`;
  });
  after(async () => {
    await cleanup();
    await a.close();
    await b.close();
  });

  it('wakes the engine; two engines send it once to each, without its text', async () => {
    const heard: string[] = [];
    const unlisten = await a.listenCrewMessages((p) => heard.push(p), () => undefined);
    const id = await notice();
    for (let i = 0; i < 100 && !heard.includes(`crew_notice:${OPERATOR}`); i++) await new Promise((r) => setTimeout(r, 20));
    await unlisten();
    assert.ok(heard.includes(`crew_notice:${OPERATOR}`));

    const sender = new FakeSender(new FakeClock(new Date()));
    await Promise.all([pusher(a, sender).run(), pusher(b, sender).run()]);
    const ours = sender.sent.filter((m) => m.payload.data.notice_id === id);
    assert.deepEqual(ours.map((m) => m.target).sort(), ['crew-en', 'crew-ja'], 'once each, not to whoever wrote it');
    assert.ok(!JSON.stringify(ours).includes('Aki'), 'never the text');
    assert.deepEqual(await results(id), ['sent', 'sent']);
    await pusher(a, sender).run();
    assert.equal(sender.sent.filter((m) => m.payload.data.notice_id === id).length, 2);
  });

  it('waits for the end of a shift', async () => {
    await sql`insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by)
      values (${SHIFT}, ${OPERATOR}, ${VEHICLE}, 'Bus 1', ${JA})`;
    await sql`insert into public.shift_crew (operator_id, shift_id, user_id, role) values (${OPERATOR}, ${SHIFT}, ${JA}, 'driver')`;
    const id = await notice(JA);
    const sender = new FakeSender(new FakeClock(new Date()));
    await pusher(a, sender).run();
    assert.equal(sender.sent.length, 0);
    await sql`update public.shift set ended_at = now(), ended_how = 'by_hand' where id = ${SHIFT}`;
    await pusher(a, sender).run();
    assert.deepEqual(sender.sent.map((m) => m.payload.data.notice_id), [id]);
  });

  it('tries again later after an outage; a target FCM no longer knows is forgotten', async () => {
    const id = await notice(EN);
    const sender = new FakeSender(new FakeClock(new Date()));
    sender.script = [{ ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false }];
    await pusher(a, sender).run();
    assert.deepEqual(await results(id), ['retry']);
    await pusher(a, sender).run();
    assert.equal(sender.attempts.length, 1, 'not before its time');
    await sql`update private.crew_notice_push set not_before = now() where notice_id = ${id}`;
    sender.script = [{ ok: false, code: 'UNREGISTERED', retryable: false, invalidTarget: true }];
    await pusher(a, sender).run();
    assert.deepEqual(await results(id), ['invalid_token']);
    assert.equal((await sql`select 1 from private.crew_push_token where token = 'crew-en'`).length, 0);
  });

  it('makes a late message a post once, with two engines, when its 20 seconds are over', async () => {
    const [trip] = await sql<{ id: string }[]>`
      insert into public.trip_instance (operator_id, service_date, kind, vehicle_id, status, title)
      values (${OPERATOR}, current_date, 'live', ${VEHICLE}, 'planned', '{"en": "Outing"}') returning id`;
    assert.ok(trip);
    const heard: string[] = [];
    const unlisten = await a.listenCrewMessages((p) => heard.push(p), () => undefined);
    const id = crypto.randomUUID();
    await sql`insert into public.late_message (id, operator_id, trip_instance_id, user_id, minutes, reason, goes_out_at)
      values (${id}, ${OPERATOR}, ${trip.id}, ${JA}, 10, 'traffic', now() + interval '1 hour')`;
    for (let i = 0; i < 100 && heard.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await unlisten();
    assert.deepEqual(heard, [`late_message:${OPERATOR}`]);
    await a.publishLateMessages();
    const posts = async (): Promise<number> => (await sql`select 1 from public.post where trip_instance_id = ${trip.id}`).length;
    assert.equal(await posts(), 0, 'not before');
    await sql`update public.late_message set goes_out_at = now() where id = ${id}`;
    const n = await Promise.all([a.publishLateMessages(), b.publishLateMessages()]);
    assert.equal(n[0] + n[1], 1);
    assert.equal(await posts(), 1);
  });

  it('a changed plan wakes the engine; two engines tell the person once, without names or times (server#467)', async () => {
    await sql`update public.operator set crew_quiet_from = null, crew_quiet_to = null where id = ${OPERATOR}`;
    const heard: string[] = [];
    const unlisten = await a.listenCrewMessages((p) => heard.push(p), () => undefined);
    await sql`insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at)
      values (${OPERATOR}, current_date + 2, ${JA}, ${VEHICLE}, now() + interval '2 days', now() + interval '50 hours')`;
    for (let i = 0; i < 100 && heard.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await unlisten();
    assert.deepEqual(heard, [`planned_shift:${OPERATOR}`]);
    const sender = new FakeSender(new FakeClock(new Date()));
    await pusher(a, sender).run();
    assert.equal(sender.sent.length, 0, 'more changes may follow');
    await sql`update private.planned_shift_change set notify_first = now() - interval '10 minutes', notify_last = now() - interval '10 minutes' where user_id = ${JA}`;
    await Promise.all([pusher(a, sender).run(), pusher(b, sender).run()]);
    await pusher(b, sender).run();
    assert.deepEqual(sender.sent.map((m) => [m.target, m.payload.data.type]), [['crew-ja', 'plan_change']]);
    assert.ok(!JSON.stringify(sender.sent).includes('Bus 1'));
  });

  it('reminds of a shift once, until it begins', async () => {
    await sql`insert into public.planned_shift (operator_id, service_date, user_id, starts_at, ends_at)
      values (${OPERATOR}, current_date, ${JA}, now() + interval '50 minutes', now() + interval '3 hours')`;
    // Planned yesterday; the trigger would keep the time of the insert.
    await sql.begin(async (tx) => {
      await tx`alter table public.planned_shift disable trigger planned_shift_start_set`;
      await tx`update public.planned_shift set start_set_at = now() - interval '1 day' where user_id = ${JA}`;
      await tx`alter table public.planned_shift enable trigger planned_shift_start_set`;
    });
    await sql`delete from private.planned_shift_change where user_id = ${JA}`;
    const sender = new FakeSender(new FakeClock(new Date()));
    await Promise.all([pusher(a, sender).run(), pusher(b, sender).run()]);
    await pusher(b, sender).run();
    assert.deepEqual(sender.sent.map((m) => [m.target, m.payload.data.type]), [['crew-ja', 'shift_reminder']]);
    const ttl = Number.parseInt(sender.sent[0]?.payload.android.ttl ?? '', 10);
    assert.ok(ttl > 2900 && ttl <= 3000, 'of no use once the shift begins');
  });
});
