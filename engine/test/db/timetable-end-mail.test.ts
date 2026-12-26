/**
 * Emails to owners about timetables that end soon (server#521) against the
 * local Supabase database: through the store and the mailer, with a stand-in
 * for the mail server and two engines on two connections. Which timetables,
 * who and when: pgTAP 99_timetable_ends_mail_test.sql. Removes everything it
 * created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { silentLogger } from '../../src/log.ts';
import { TimetableEndMailer } from '../../src/mail/timetable-end.ts';
import type { MailMessage, MailResult, MailSender } from '../../src/mail/types.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'a5210000-0000-4000-8000-000000000001';
const OWNERS = ['a5210000-0000-4000-8000-0000000000a1', 'a5210000-0000-4000-8000-0000000000a2'] as const;
const CALENDARS = ['a5210000-0000-4000-8000-0000000000d1', 'a5210000-0000-4000-8000-0000000000d2'] as const;

const a = new PgStore(DATABASE_URL, { max: 2 });
const b = new PgStore(DATABASE_URL, { max: 2 });
const sql = a.sql;

class FakeMail implements MailSender {
  sent: MailMessage[] = [];
  next: MailResult[] = [];
  send(m: MailMessage): Promise<MailResult> {
    const r = this.next.shift() ?? { outcome: 'sent' };
    if (r.outcome === 'sent') this.sent.push(m);
    return Promise.resolve(r);
  }
  /** What our owners got since the last call. */
  take(): MailMessage[] {
    const ours = this.sent.filter((m) => m.to.endsWith('@timetable-end-mail.example.org')).sort((x, y) => x.to.localeCompare(y.to));
    this.sent = [];
    return ours;
  }
}

const sender = new FakeMail();
const mailer = (store: PgStore): TimetableEndMailer => new TimetableEndMailer({ store, sender, clock: new FakeClock(new Date()), log: silentLogger, officeUrl: null });

/** A zone where it is about noon now: emails are only queued during the day. */
function noon(): string {
  const offset = ((12 - new Date().getUTCHours() + 36) % 24) - 12;
  return offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${String(Math.abs(offset))}`;
}

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OPERATOR}`;
  await sql`delete from auth.users where id = any(${[...OWNERS]}::uuid[])`;
}

describe('timetable end mails against the database', () => {
  const zone = noon();
  let day = '';

  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, email) values (${OWNERS[0]}, 'one@timetable-end-mail.example.org'), (${OWNERS[1]}, 'two@timetable-end-mail.example.org')`;
    // A new slug each run: slugs are never used again for another operator.
    await sql`insert into public.operator (id, slug, name, timezone) values (${OPERATOR}, ${`timetable-end-${String(Date.now())}`}, '{"en": "End test"}', ${zone})`;
    await sql`insert into public.staff_role (operator_id, user_id, role) select ${OPERATOR}, unnest(${[...OWNERS]}::uuid[]), 'owner'`;
    await sql.begin(async (tx) => {
      const [r] = await tx<{ id: string }[]>`insert into public.route (operator_id, name) values (${OPERATOR}, '{"ja": "北線", "en": "North"}') returning id`;
      const [p] = await tx<{ id: string }[]>`insert into public.trip_pattern (operator_id, route_id, name) values (${OPERATOR}, ${r?.id ?? ''}, 'n') returning id`;
      for (const [i, c] of CALENDARS.entries()) {
        await tx`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, updated_at)
          select ${c}, ${OPERATOR}, 'c', ${i === 0 ? 31 : 96}::int, d - 100, d + 20, now() - interval '2 days' from private.operator_today(${OPERATOR}) d`;
        await tx`insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time) values (${OPERATOR}, ${p?.id ?? ''}, ${c}, 28800)`;
      }
    });
    const [e] = await sql<{ day: string }[]>`select end_date::text as day from public.service_calendar where id = ${CALENDARS[0]}`;
    day = e?.day ?? '';
  });
  after(async () => {
    await cleanup();
    await a.close();
    await b.close();
  });

  it('both owners get one mail with the route and its last day, also with two engines', async () => {
    await Promise.all([mailer(a).run(), mailer(b).run()]);
    await mailer(a).run();
    await mailer(b).run();
    const mails = sender.take();
    assert.deepEqual(mails.map((m) => m.to.split('@')[0]), ['one', 'two']);
    const [y, , d] = day.split('-').map(Number);
    for (const m of mails) {
      assert.ok(m.subject.endsWith('A timetable ends soon: End test'));
      assert.match(m.text, new RegExp(`\\n- 北線: ${String(y)}年\\d+月${String(d)}日\\([月火水木金土日]\\)\\n\\n`));
      assert.match(m.text, new RegExp(`\\n- North: \\w+day ${String(d)} \\w+ ${String(y)}\\n\\n`));
    }
  });

  it('another last day: told again; a failed one is sent at the retry, not twice', async () => {
    // Set back in one go: a change today is not told today.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update public.service_calendar set end_date = end_date + 5, updated_at = now() - interval '2 days' where operator_id = ${OPERATOR}`;
    });
    sender.next = [{ outcome: 'retry', code: 'ECONNECTION CONN' }];
    await mailer(a).run();
    await mailer(a).run();
    assert.equal(sender.take().length, 1, 'the first waits a minute');
    await sql`update private.timetable_end_mail set not_before = now() where not_before is not null and operator_id = ${OPERATOR}`;
    await mailer(b).run();
    await mailer(b).run();
    assert.equal(sender.take().length, 1);
  });
});
