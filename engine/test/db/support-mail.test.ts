/**
 * Emails to owners about support access (server#198) against the local
 * Supabase database (`npx supabase db reset` first): grant, extend and end
 * through the store and the mailer, with a stand-in for the mail server. Two
 * engines on two connections, a retry and a grant that ran out. Removes
 * everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { silentLogger } from '../../src/log.ts';
import { SupportMailer } from '../../src/mail/support.ts';
import type { MailMessage, MailResult, MailSender } from '../../src/mail/types.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'a1980000-0000-4000-8000-000000000001';
const OWNERS = ['a1980000-0000-4000-8000-0000000000a1', 'a1980000-0000-4000-8000-0000000000a2'] as const;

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
  /** What our owners got since the last call: "address: English subject". */
  take(): string[] {
    const ours = this.sent.filter((m) => m.to.endsWith('@support-mail.example.org')).map((m) => `${m.to.split('@')[0] ?? ''}: ${m.subject.split(' / ')[1] ?? ''}`);
    this.sent = [];
    return ours.sort();
  }
}

const sender = new FakeMail();
const mailer = (store: PgStore): SupportMailer => new SupportMailer({ store, sender, clock: new FakeClock(new Date()), log: silentLogger, officeUrl: null });
const asOwner = async (call: 'grant7' | 'grant30' | 'end'): Promise<void> => {
  await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: OWNERS[0], role: 'authenticated' })}, true)`;
    if (call === 'end') await tx`select public.end_support_access(${OPERATOR})`;
    else await tx`select public.grant_support_access(${OPERATOR}, ${call === 'grant7' ? 7 : 30})`;
  });
};

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OPERATOR}`;
  await sql`delete from auth.users where id = any(${[...OWNERS]}::uuid[])`;
}

describe('support access mails against the database', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, email) values (${OWNERS[0]}, 'one@support-mail.example.org'), (${OWNERS[1]}, 'two@support-mail.example.org')`;
    // A new slug each run: slugs are never used again for another operator.
    await sql`insert into public.operator (id, slug, name, timezone) values (${OPERATOR}, ${`support-mail-${String(Date.now())}`}, '{"en": "Mail test"}', 'Asia/Tokyo')`;
    await sql`insert into public.staff_role (operator_id, user_id, role) select ${OPERATOR}, unnest(${[...OWNERS]}::uuid[]), 'owner'`;
  });
  after(async () => {
    await cleanup();
    await a.close();
    await b.close();
  });

  it('start: both owners once, also with two engines', async () => {
    await asOwner('grant7');
    await Promise.all([mailer(a).run(), mailer(b).run()]);
    await mailer(a).run();
    assert.deepEqual(sender.take(), ['one: The Buspilot team can now edit: Mail test', 'two: The Buspilot team can now edit: Mail test']);
  });

  it('extended: one mail each; a failed one is sent at the retry, not twice', async () => {
    await asOwner('grant30');
    // Both are queued at the same moment, in no fixed order: here `one` comes first.
    await sql`update private.support_mail set event_at = event_at - interval '1 second' where user_id = ${OWNERS[0]}`;
    sender.next = [{ outcome: 'retry', code: 'ECONNECTION CONN' }];
    await mailer(a).run();
    await mailer(a).run();
    assert.deepEqual(sender.take(), ['two: The Buspilot team can edit for longer: Mail test'], 'the first waits a minute');
    await sql`update private.support_mail set not_before = now() where not_before is not null and user_id = any(${[...OWNERS]}::uuid[])`;
    await mailer(b).run();
    await mailer(b).run();
    assert.deepEqual(sender.take(), ['one: The Buspilot team can edit for longer: Mail test']);
  });

  it('ended early, then a grant that runs out', async () => {
    await asOwner('end');
    await mailer(a).run();
    assert.deepEqual(sender.take(), ['one: The Buspilot team can no longer edit: Mail test', 'two: The Buspilot team can no longer edit: Mail test']);
    await sql`insert into public.support_access (operator_id, granted_at, valid_until) values (${OPERATOR}, now() - interval '1 hour', now() + interval '1 day')`;
    await mailer(a).run();
    assert.equal(sender.take().length, 2, 'started');
    await sql`update public.support_access set valid_until = now() - interval '2 minutes' where operator_id = ${OPERATOR} and ended_at is null`;
    await Promise.all([mailer(a).run(), mailer(b).run()]);
    await mailer(a).run();
    assert.deepEqual(sender.take(), ['one: The Buspilot team can no longer edit: Mail test', 'two: The Buspilot team can no longer edit: Mail test']);
  });

  it('two engines racing for many mails send each once', async () => {
    await sql`insert into public.support_access (operator_id, granted_at, valid_until) select ${OPERATOR}, now() - n * interval '1 minute', now() + interval '1 day' from generate_series(1, 10) n`;
    for (let i = 0; i < 25; i++) await Promise.all([mailer(a).run(), mailer(b).run()]);
    assert.equal(sender.take().length, 20);
    const rows = await sql<{ n: number }[]>`select count(*)::int as n from private.support_mail where user_id = any(${[...OWNERS]}::uuid[]) and (state <> 'sent' or attempts > 2)`;
    assert.equal(rows[0]?.n, 0);
  });
});
