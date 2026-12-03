/**
 * News pushes (server#136) against the local Supabase database (`npx
 * supabase db reset` first): the store calls and the pusher end to end, with
 * a fake FCM. Two engines on two connections, a restart, an edit, an old
 * post and an invalid target. Removes everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { NewsPusher } from '../../src/alerts/news.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock, FakeSender } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const AUDIENCE = 'd0000000-0000-4000-8000-000000000601';
const DEV = {
  ja: 'a1e90000-0000-4000-8000-000000000001',
  en: 'a1e90000-0000-4000-8000-000000000002',
  outsider: 'a1e90000-0000-4000-8000-000000000003',
} as const;
const POST = {
  fresh: 'a1e90000-0000-4000-8000-0000000000a1',
  old: 'a1e90000-0000-4000-8000-0000000000a2',
} as const;

const a = new PgStore(DATABASE_URL, { max: 2 });
const b = new PgStore(DATABASE_URL, { max: 2 });
const sql = a.sql;

async function cleanup(): Promise<void> {
  await sql`delete from public.post where id = any(${Object.values(POST)}::uuid[])`;
  await sql`delete from auth.users where id = any(${Object.values(DEV)}::uuid[])`;
}

describe('news pushes against the seeded database', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, is_anonymous) select unnest(${Object.values(DEV)}::uuid[]), true`;
    await sql`
      insert into public.device (id, push_token, language) values
        (${DEV.ja}, 'fid-news-ja', 'ja'), (${DEV.en}, 'fid-news-en', 'en'), (${DEV.outsider}, 'fid-news-out', 'en')`;
    await sql`
      insert into public.membership (operator_id, device_id, audience_id)
      select ${OPERATOR}, unnest(${[DEV.ja, DEV.en]}::uuid[]), ${AUDIENCE}`;
    await sql`
      insert into public.post (id, operator_id, category, title, body, published_at, send_push) values
        (${POST.fresh}, ${OPERATOR}, 'cancellation', '{"ja": "運休", "en": "Cancelled"}', '{"ja": "本日は運休です。", "en": "No service today."}',
         now() - interval '1 minute', true),
        (${POST.old}, ${OPERATOR}, 'general', '{"en": "Old"}', '{"en": "Old news."}', now() - interval '2 days', true)`;
  });
  after(async () => {
    await cleanup();
    await a.close();
    await b.close();
  });

  it('two engines send the post once to each member, in their language; never again', async () => {
    const clock = new FakeClock(new Date());
    const sender = new FakeSender(clock);
    const one = new NewsPusher({ store: a, sender, clock, log: silentLogger });
    const two = new NewsPusher({ store: b, sender, clock, log: silentLogger });
    await Promise.all([one.run(), two.run()]);
    const ours = sender.sent.filter((m) => m.payload.data.post_id === POST.fresh);
    assert.deepEqual(ours.map((m) => m.target).sort(), ['fid-news-en', 'fid-news-ja'], 'members only, once each');
    assert.equal(ours.find((m) => m.target === 'fid-news-ja')?.payload.notification.title, '運休');
    assert.equal(ours.find((m) => m.target === 'fid-news-en')?.payload.notification.body, 'No service today.');
    assert.equal(ours[0]?.payload.data.category, 'cancellation');
    assert.ok(!sender.sent.some((m) => m.payload.data.post_id === POST.old), 'a post published 2 days ago is not pushed');

    const rows = await sql<{ result: string; sent: boolean }[]>`
      select result, sent_at is not null as sent from public.post_delivery where post_id = ${POST.fresh}`;
    assert.deepEqual(rows.map((r) => `${r.result}:${String(r.sent)}`), ['sent:true', 'sent:true']);

    // Edited, and a restarted engine: nothing again.
    await sql`update public.post set title = '{"en": "Cancelled (edited)"}', published_at = now() where id = ${POST.fresh}`;
    const restarted = new NewsPusher({ store: a, sender, clock, log: silentLogger });
    await restarted.run();
    assert.equal(sender.sent.filter((m) => m.payload.data.post_id === POST.fresh).length, 2);
  });

  it('a queued delivery left by a stopped engine is sent by the next; an invalid target is cleared', async () => {
    await sql`
      insert into public.post_delivery (post_id, device_id) values (${POST.fresh}, ${DEV.outsider})`;
    // The outsider does not list the post: not due, even when queued.
    assert.equal((await a.loadPostDeliveries(500, 6 * 3600)).filter((d) => d.postId === POST.fresh).length, 0);
    await sql`
      insert into public.membership (operator_id, device_id, audience_id) values (${OPERATOR}, ${DEV.outsider}, ${AUDIENCE})`;
    const due = (await a.loadPostDeliveries(500, 6 * 3600)).filter((d) => d.postId === POST.fresh);
    assert.deepEqual(due.map((d) => d.deviceId), [DEV.outsider]);

    const clock = new FakeClock(new Date());
    const sender = new FakeSender(clock);
    sender.script = [{ ok: false, code: 'UNREGISTERED', retryable: false, invalidTarget: true }];
    await new NewsPusher({ store: a, sender, clock, log: silentLogger }).run();
    const [dev] = await sql<{ push_token: string | null }[]>`select push_token from public.device where id = ${DEV.outsider}`;
    assert.equal(dev?.push_token, null, 'push token cleared');
    const [row] = await sql<{ result: string }[]>`
      select result from public.post_delivery where post_id = ${POST.fresh} and device_id = ${DEV.outsider}`;
    assert.equal(row?.result, 'invalid_token');
  });

  it('a send that may work later is queued again with not_before', async () => {
    await sql`update public.device set push_token = 'fid-news-out-2' where id = ${DEV.outsider}`;
    await sql`update public.post_delivery set result = 'queued' where post_id = ${POST.fresh} and device_id = ${DEV.outsider}`;
    const clock = new FakeClock(new Date());
    const sender = new FakeSender(clock);
    const unavailable = { ok: false as const, code: 'UNAVAILABLE', retryable: true, invalidTarget: false };
    sender.script = [unavailable, unavailable, unavailable, unavailable];
    const pusher = new NewsPusher({ store: a, sender, clock, log: silentLogger, sleep: () => Promise.resolve() });
    await pusher.run();
    const [row] = await sql<{ result: string; waits: boolean }[]>`
      select result, not_before > now() + interval '4 minutes' as waits
        from public.post_delivery where post_id = ${POST.fresh} and device_id = ${DEV.outsider}`;
    assert.deepEqual(row, { result: 'queued', waits: true });
    assert.equal((await a.loadPostDeliveries(500, 6 * 3600)).filter((d) => d.postId === POST.fresh).length, 0, 'not due before not_before');
  });
});
