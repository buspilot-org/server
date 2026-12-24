/**
 * Emails to owners about keys of the public API (server#451) against the
 * local Supabase database: make, change, replace and a key that ends soon,
 * through the store and the mailer, with a stand-in for the mail server and
 * two engines on two connections. Also what pgTAP can't see inside one
 * transaction: the notifications on buspilot_api. Removes everything it
 * created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { silentLogger } from '../../src/log.ts';
import { ApiKeyMailer } from '../../src/mail/api-key.ts';
import type { MailMessage, MailResult, MailSender } from '../../src/mail/types.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'a4510000-0000-4000-8000-000000000001';
const OWNERS = ['a4510000-0000-4000-8000-0000000000a1', 'a4510000-0000-4000-8000-0000000000a2'] as const;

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
    const ours = this.sent.filter((m) => m.to.endsWith('@api-key-mail.example.org')).sort((x, y) => x.to.localeCompare(y.to));
    this.sent = [];
    return ours;
  }
}

const sender = new FakeMail();
const mailer = (store: PgStore): ApiKeyMailer => new ApiKeyMailer({ store, sender, clock: new FakeClock(new Date()), log: silentLogger, officeUrl: null });
const subjects = (mails: MailMessage[]): string[] => mails.map((m) => `${m.to.split('@')[0] ?? ''}: ${m.subject.split(' / ')[1] ?? ''}`);
const both = (subject: string): string[] => [`one: ${subject}`, `two: ${subject}`];

interface Key { id: string; key: string }

/** Runs one statement as the first owner and returns its single value. */
async function asOwner<T>(statement: string, args: (string | null)[] = []): Promise<T> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: OWNERS[0], role: 'authenticated' })}, true)`;
    const [r] = await tx.unsafe<{ v: T }[]>(`select ${statement} as v`, args);
    assert.ok(r);
    return r.v;
  });
}

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OPERATOR}`;
  await sql`delete from auth.users where id = any(${[...OWNERS]}::uuid[])`;
}

describe('API key mails against the database', () => {
  const heard: string[] = [];
  let unlisten: (() => Promise<void>) | null = null;
  let key: Key;

  /** The notifications since the last call, once `want` has come. */
  async function notified(want: string): Promise<string[]> {
    for (let i = 0; i < 100 && !heard.includes(want); i++) await new Promise((r) => setTimeout(r, 20));
    return [...new Set(heard.splice(0))];
  }

  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, email) values (${OWNERS[0]}, 'one@api-key-mail.example.org'), (${OWNERS[1]}, 'two@api-key-mail.example.org')`;
    // A new slug each run: slugs are never used again for another operator.
    await sql`insert into public.operator (id, slug, name, timezone, plan) values (${OPERATOR}, ${`api-key-mail-${String(Date.now())}`}, '{"en": "Key test"}', 'Asia/Tokyo', 'public_transport')`;
    await sql`insert into public.staff_role (operator_id, user_id, role) select ${OPERATOR}, unnest(${[...OWNERS]}::uuid[]), 'owner'`;
    const listening = await b.sql.listen('buspilot_api', (payload) => { heard.push(payload); });
    unlisten = () => listening.unlisten();
  });
  after(async () => {
    await unlisten?.();
    await cleanup();
    await a.close();
    await b.close();
  });

  it('made: the engine is told, both owners get one mail without the key, also with two engines', async () => {
    key = await asOwner<Key>(`public.create_api_key('${OPERATOR}', 'Board', true)`);
    assert.match(key.key, /^bpk_[0-9a-f]{8}_[0-9a-f]{48}$/);
    assert.ok((await notified(`key:${OPERATOR}`)).includes(`key:${OPERATOR}`));
    await Promise.all([mailer(a).run(), mailer(b).run()]);
    await mailer(a).run();
    await mailer(b).run();
    const mails = sender.take();
    assert.deepEqual(subjects(mails), both('New API key: Key test'));
    for (const m of mails) {
      assert.ok(m.text.includes(`The key starts with: ${key.key.slice(0, 12)}\n`));
      assert.ok(!m.text.includes(key.key.slice(13)), 'never the secret');
    }
  });

  it('may publish notices: a mail that says so; a failed one is sent at the retry, not twice', async () => {
    const change = (permissions: string): Promise<string> => asOwner<string>(
      `public.update_api_key('${key.id}', (select updated_at from private.api_key where id = '${key.id}'), 'Board', true, null, '${permissions}', null)::text`);
    await change('{trips:read,notices:publish}');
    sender.next = [{ outcome: 'retry', code: 'ECONNECTION CONN' }];
    await mailer(a).run();
    await mailer(a).run();
    assert.equal(sender.take().length, 1, 'the first waits a minute');
    await sql`update private.api_key_mail set not_before = now() where not_before is not null and user_id = any(${[...OWNERS]}::uuid[])`;
    await mailer(b).run();
    await mailer(b).run();
    const [m, ...others] = sender.take();
    assert.equal(others.length, 0);
    assert.match(m?.text ?? '', /New:\n- publish notices/);
    await change('{trips:read}');
    await mailer(a).run();
    assert.deepEqual(sender.take(), [], 'less: no mail');
  });

  it('ends soon: one reminder per end', async () => {
    await sql`update private.api_key set expires_at = now() + interval '10 days' where id = ${key.id}`;
    await Promise.all([mailer(a).run(), mailer(b).run()]);
    await mailer(a).run();
    await mailer(a).run();
    assert.deepEqual(subjects(sender.take()), both('An API key ends soon: Key test'));
  });

  it('replaced: says until when the old key works', async () => {
    const next = await asOwner<Key>(`public.replace_api_key('${key.id}', false, now() + interval '1 year')`);
    await mailer(a).run();
    const mails = sender.take();
    assert.deepEqual(subjects(mails), both('API key replaced: Key test'));
    assert.match(mails[0]?.text ?? '', /The old key works until: \w+day /);
    assert.ok(mails[0]?.text.includes(next.key.slice(0, 12)));
  });

  it('two owners at once cannot get past ten active keys', async () => {
    // One active key so far (the replaced one doesn't count): eight more make nine.
    for (let i = 0; i < 8; i++) await asOwner<Key>(`public.create_api_key('${OPERATOR}', 'K${String(i)}', true)`);
    const results = await Promise.allSettled([1, 2].map((n) => asOwner<Key>(`public.create_api_key('${OPERATOR}', 'P${String(n)}', true)`)));
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  });

  it('the engine is told when a key ends and when the plan changes, not when a day is counted', async () => {
    await notified(`key:${OPERATOR}`);
    await sql`select private.add_api_key_requests(${JSON.stringify([{ key: key.id, requests: 3 }])}::text::jsonb)`;
    await sql`update public.operator set plan = 'large' where id = ${OPERATOR}`;
    assert.deepEqual(await notified('plan'), ['plan']);
    await asOwner<boolean>(`public.end_api_key('${key.id}')`);
    assert.deepEqual(await notified(`key:${OPERATOR}`), [`key:${OPERATOR}`]);
  });
});
