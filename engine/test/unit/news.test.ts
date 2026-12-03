/**
 * News pushes (server#136): the message, and the pusher's exactly-once,
 * retry and invalid-target handling against an in-memory store. Who gets a
 * post is decided by the database: pgTAP 38_news_push_test.sql and
 * test/db/news.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPostPayload, postText, shorten } from '../../src/alerts/messages.ts';
import { NewsPusher } from '../../src/alerts/news.ts';
import type { NewsStore, PostDelivery } from '../../src/alerts/types.ts';
import { silentLogger } from '../../src/log.ts';
import { FakeClock, FakeSender } from '../replay/harness.ts';

const NOW = new Date('2026-12-03T09:00:00+09:00');

function delivery(postId: string, deviceId: string, opts: Partial<PostDelivery> = {}): PostDelivery {
  return {
    postId, deviceId, operatorId: 'op-1', routeId: null, category: 'general',
    title: { ja: '運休のお知らせ', en: 'Service cancelled' },
    body: { ja: '本日の朝便Aは運休です。', en: 'Morning route A does not run today.' },
    publishedAt: new Date(NOW.getTime() - 60_000), expiresAt: null,
    pushToken: `fid-${deviceId}`, language: 'en',
    ...opts,
  };
}

/** In-memory version of post_push and post_delivery. */
class FakeNewsStore implements NewsStore {
  /** Posts the database would take next, with their recipients. */
  due = new Map<string, PostDelivery[]>();
  readonly taken = new Set<string>();
  /** post:device → delivery and result. */
  readonly rows = new Map<string, { d: PostDelivery; result: string; sentAt: Date | null; notBefore?: Date | null }>();
  cleared: string[] = [];
  failStart = 0;
  claimPostPushes(): Promise<{ postId: string; recipients: number }[]> {
    const out: { postId: string; recipients: number }[] = [];
    for (const [postId, ds] of this.due) {
      if (this.taken.has(postId)) continue;
      this.taken.add(postId);
      for (const d of ds) this.rows.set(`${d.postId}:${d.deviceId}`, { d, result: 'queued', sentAt: null });
      out.push({ postId, recipients: ds.length });
    }
    return Promise.resolve(out);
  }
  loadPostDeliveries(limit: number): Promise<PostDelivery[]> {
    // Rows queued again with a wait are not due in the same run.
    return Promise.resolve([...this.rows.values()].filter((r) => r.result === 'queued' && !r.notBefore).slice(0, limit).map((r) => r.d));
  }
  startPostDelivery(postId: string, deviceId: string): Promise<boolean> {
    if (this.failStart > 0) {
      this.failStart--;
      return Promise.reject(new Error('connection lost'));
    }
    const r = this.rows.get(`${postId}:${deviceId}`);
    if (r?.result !== 'queued') return Promise.resolve(false);
    r.result = 'pending';
    return Promise.resolve(true);
  }
  finishPostDelivery(postId: string, deviceId: string, sentAt: Date | null, result: string): Promise<void> {
    const r = this.rows.get(`${postId}:${deviceId}`);
    if (r) Object.assign(r, { sentAt, result });
    return Promise.resolve();
  }
  requeuePostDelivery(postId: string, deviceId: string, notBefore: Date | null): Promise<void> {
    const r = this.rows.get(`${postId}:${deviceId}`);
    if (r?.result === 'pending') Object.assign(r, { result: 'queued', notBefore });
    return Promise.resolve();
  }
  notBefore(postId: string, deviceId: string): Date | null | undefined {
    return this.rows.get(`${postId}:${deviceId}`)?.notBefore;
  }
  clearPushToken(deviceId: string): Promise<void> {
    this.cleared.push(deviceId);
    return Promise.resolve();
  }
  result(postId: string, deviceId: string): string | undefined {
    return this.rows.get(`${postId}:${deviceId}`)?.result;
  }
}

function setup(opts: { batch?: number } = {}): { store: FakeNewsStore; sender: FakeSender; clock: FakeClock; pusher: NewsPusher; slept: number[] } {
  const clock = new FakeClock(NOW);
  const store = new FakeNewsStore();
  const sender = new FakeSender(clock);
  const slept: number[] = [];
  const pusher = new NewsPusher({
    store, sender, clock, log: silentLogger,
    config: { batch: opts.batch ?? 500 },
    sleep: (ms) => { slept.push(ms); clock.set(new Date(clock.now().getTime() + ms)); return Promise.resolve(); },
  });
  return { store, sender, clock, pusher, slept };
}

describe('news push message', () => {
  it('type post with the post and operator, in the news channel', () => {
    const p = buildPostPayload(delivery('post-1', 'd1', { routeId: 'route-1', category: 'cancellation' }), NOW);
    assert.deepEqual(p.data, {
      v: '1', type: 'post', post_id: 'post-1', operator_id: 'op-1', route_id: 'route-1', category: 'cancellation',
      published_at: new Date(NOW.getTime() - 60_000).toISOString(),
    });
    assert.deepEqual(p.notification, { title: 'Service cancelled', body: 'Morning route A does not run today.' });
    assert.equal(p.android.notification.channel_id, 'news');
    assert.equal(p.android.notification.tag, 'post:post-1');
    assert.equal(p.android.priority, 'HIGH', 'cancellations and delays: high');
    assert.equal(buildPostPayload(delivery('post-1', 'd1', { category: 'delay' }), NOW).android.priority, 'HIGH');
    assert.equal(buildPostPayload(delivery('post-1', 'd1', { category: 'general' }), NOW).android.priority, 'NORMAL');
    assert.equal(buildPostPayload(delivery('post-1', 'd1', { category: 'event' }), NOW).android.priority, 'NORMAL');
    assert.equal(p.android.ttl, '86400s', 'no expiry: a day');
    assert.equal(p.apns.headers['apns-collapse-id'], 'post:post-1');
    assert.equal(p.apns.payload.aps['thread-id'], 'news:op-1');
    for (const v of Object.values(p.data)) assert.equal(typeof v, 'string');
  });

  it('route_id is empty without a route; TTL until the post expires', () => {
    const p = buildPostPayload(delivery('post-1', 'd1', { expiresAt: new Date(NOW.getTime() + 2 * 3600_000) }), NOW);
    assert.equal(p.data.route_id, '');
    assert.equal(p.android.ttl, '7200s');
    assert.equal(p.apns.headers['apns-expiration'], String(Math.floor(NOW.getTime() / 1000) + 7200));
  });

  it('in the device language: ja, en, other languages English, none Japanese', () => {
    assert.equal(postText(delivery('p', 'd', { language: 'ja' })).title, '運休のお知らせ');
    assert.equal(postText(delivery('p', 'd', { language: 'en-GB' })).title, 'Service cancelled');
    assert.equal(postText(delivery('p', 'd', { language: 'de' })).title, 'Service cancelled');
    assert.equal(postText(delivery('p', 'd', { language: null })).body, '本日の朝便Aは運休です。');
  });

  it('a post in one language only is sent in that language, title and body alike', () => {
    const onlyJa = delivery('p', 'd', { language: 'en', title: { ja: 'お知らせ' }, body: { ja: '本文です。', en: 'Body.' } });
    assert.deepEqual(postText(onlyJa), { title: 'お知らせ', body: '本文です。' });
    const onlyEn = delivery('p', 'd', { language: 'ja', title: { en: 'Notice', ja: '' }, body: { en: 'Text.' } });
    assert.deepEqual(postText(onlyEn), { title: 'Notice', body: 'Text.' });
  });

  it('the body is the start of the post on one line', () => {
    const long = 'あ'.repeat(300);
    const { body } = postText(delivery('p', 'd', { language: 'ja', body: { ja: `一行目\n\n二行目  ${long}` } }));
    assert.equal([...new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(body)].length, 120);
    assert.ok(body.startsWith('一行目 二行目 あ'));
    assert.ok(body.endsWith('…'));
  });

  it('shorten never cuts an emoji or a combined character in half', () => {
    assert.equal(shorten('abc', 3), 'abc');
    assert.equal(shorten('👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧', 2), '👨‍👩‍👧…');
    assert.equal(shorten('  a \n b  ', 10), 'a b');
  });
});

describe('news pusher', () => {
  it('sends each queued delivery once, also over several runs', async () => {
    const { store, sender, pusher } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1'), delivery('post-1', 'd2', { language: 'ja' })]);
    await pusher.run();
    assert.equal(sender.sent.length, 2);
    assert.deepEqual(sender.sent.map((m) => m.target).sort(), ['fid-d1', 'fid-d2']);
    assert.equal(sender.sent.find((m) => m.target === 'fid-d2')?.payload.notification.title, '運休のお知らせ');
    assert.equal(store.result('post-1', 'd1'), 'sent');
    await pusher.run();
    assert.equal(sender.sent.length, 2, 'not again');
    assert.equal(pusher.metrics.postsClaimed, 1);
    assert.equal(pusher.metrics.newsSent, 2);
  });

  it('an edited post is not sent again (taken once)', async () => {
    const { store, sender, pusher } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1')]);
    await pusher.run();
    store.due.set('post-1', [delivery('post-1', 'd1', { title: { en: 'Edited' } }), delivery('post-1', 'd3')]);
    await pusher.run();
    assert.equal(sender.sent.length, 1);
  });

  it('two engines on one database: each delivery once', async () => {
    const a = setup();
    const clock = a.clock;
    const b = new NewsPusher({ store: a.store, sender: a.sender, clock, log: silentLogger });
    a.store.due.set('post-1', ['d1', 'd2', 'd3', 'd4'].map((d) => delivery('post-1', d)));
    await Promise.all([a.pusher.run(), b.run()]);
    assert.deepEqual(a.sender.sent.map((m) => m.target).sort(), ['fid-d1', 'fid-d2', 'fid-d3', 'fid-d4']);
  });

  it('after a restart: queued deliveries are sent, pending ones (maybe sent) are not', async () => {
    const { store, sender, clock } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1'), delivery('post-1', 'd2')]);
    await store.claimPostPushes();
    await store.startPostDelivery('post-1', 'd1'); // the old engine stopped while sending this one
    const restarted = new NewsPusher({ store, sender, clock, log: silentLogger });
    await restarted.run();
    assert.deepEqual(sender.sent.map((m) => m.target), ['fid-d2']);
    assert.equal(store.result('post-1', 'd1'), 'pending');
  });

  it('works through more deliveries than one batch', async () => {
    const { store, sender, pusher } = setup({ batch: 2 });
    store.due.set('post-1', ['d1', 'd2', 'd3', 'd4', 'd5'].map((d) => delivery('post-1', d)));
    await pusher.run();
    assert.equal(sender.sent.length, 5);
  });

  it('retries with backoff, then sends', async () => {
    const { store, sender, pusher, slept } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1')]);
    sender.script = [{ ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false }, { ok: false, code: 'INTERNAL', retryable: true, invalidTarget: false, retryAfterS: 20 }];
    await pusher.run();
    assert.deepEqual(slept, [2000, 20_000]);
    assert.equal(sender.sent.length, 1);
    assert.equal(store.result('post-1', 'd1'), 'sent');
  });

  it('after the last retry a send that may work later is queued again with a wait; a configuration error is final', async () => {
    const { store, sender, pusher } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1'), delivery('post-1', 'd2')]);
    const unavailable = { ok: false as const, code: 'UNAVAILABLE', retryable: true, invalidTarget: false };
    sender.script = [{ ok: false, code: 'SENDER_ID_MISMATCH', retryable: false, invalidTarget: false }, unavailable, unavailable, unavailable, unavailable];
    await pusher.run();
    assert.equal(sender.attempts.length, 5);
    assert.equal(store.result('post-1', 'd1'), 'failed: SENDER_ID_MISMATCH');
    assert.equal(store.result('post-1', 'd2'), 'queued');
    // 2 + 10 + 30 s of retries, then 5 minutes.
    assert.equal(store.notBefore('post-1', 'd2')?.getTime(), NOW.getTime() + 42_000 + 300_000);
    assert.equal(pusher.metrics.newsFailed, 1);
    assert.equal(pusher.metrics.newsRequeued, 1);
  });

  it('logs the first final failure per code and run, counts the rest', async () => {
    const clock = new FakeClock(NOW);
    const store = new FakeNewsStore();
    const sender = new FakeSender(clock);
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log = { ...silentLogger, error: (msg: string, fields?: Record<string, unknown>) => { lines.push({ msg, fields }); }, info: (msg: string, fields?: Record<string, unknown>) => { lines.push({ msg, fields }); } };
    const pusher = new NewsPusher({ store, sender, clock, log });
    store.due.set('post-1', ['d1', 'd2', 'd3'].map((d) => delivery('post-1', d)));
    const mismatch = { ok: false as const, code: 'SENDER_ID_MISMATCH', retryable: false, invalidTarget: false };
    sender.script = [mismatch, mismatch, mismatch];
    await pusher.run();
    assert.equal(lines.filter((l) => l.msg === 'news push failed').length, 1);
    assert.equal(lines.find((l) => l.msg === 'news pushes done')?.fields?.failedCodes, 'SENDER_ID_MISMATCH=3');
  });

  it('UNREGISTERED clears the push token', async () => {
    const { store, sender, pusher } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1')]);
    sender.script = [{ ok: false, code: 'UNREGISTERED', retryable: false, invalidTarget: true }];
    await pusher.run();
    assert.deepEqual(store.cleared, ['d1']);
    assert.equal(sender.attempts.length, 1, 'not retried');
    assert.equal(store.result('post-1', 'd1'), 'invalid_token');
    assert.equal(pusher.metrics.pushTokensCleared, 1);
  });

  it('a post that expired or got too old before the attempt is not sent', async () => {
    const { store, sender, pusher } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1', { expiresAt: new Date(NOW.getTime() - 1000) })]);
    store.due.set('post-2', [delivery('post-2', 'd1', { publishedAt: new Date(NOW.getTime() - 7 * 3600_000) })]);
    await pusher.run();
    assert.equal(sender.attempts.length, 0);
    assert.equal(store.result('post-1', 'd1'), 'expired');
    assert.equal(store.result('post-2', 'd1'), 'expired');
    assert.equal(pusher.metrics.newsExpired, 2);
  });

  it('a failed claim leaves the delivery queued for the next run', async () => {
    const { store, sender, pusher } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1')]);
    store.failStart = 1;
    await pusher.run();
    assert.equal(store.result('post-1', 'd1'), 'queued');
    await pusher.run();
    assert.equal(sender.sent.length, 1);
  });

  it('stopping: nothing new starts; a send that may work later is queued again', async () => {
    const { store, sender, clock } = setup();
    store.due.set('post-1', [delivery('post-1', 'd1')]);
    const stopping: { done?: Promise<void> } = {};
    const pusher: NewsPusher = new NewsPusher({
      store, sender, clock, log: silentLogger,
      sleep: () => { stopping.done = pusher.stop(); return Promise.resolve(); },
    });
    sender.script = [{ ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false }, { ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false }];
    await pusher.run();
    await stopping.done;
    assert.equal(store.result('post-1', 'd1'), 'queued');
    await pusher.run();
    assert.equal(sender.attempts.length, 1, 'the retry wait is cut short: no second attempt');
    await pusher.run();
    assert.equal(sender.attempts.length, 1, 'a stopped pusher sends nothing');
  });

  it('stop wakes a long retry wait at once', async () => {
    const clock = new FakeClock(NOW);
    const store = new FakeNewsStore();
    const sender = new FakeSender(clock);
    // A wait that never ends by itself.
    const pusher = new NewsPusher({ store, sender, clock, log: silentLogger, sleep: () => new Promise<void>(() => undefined) });
    store.due.set('post-1', [delivery('post-1', 'd1')]);
    sender.script = [{ ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false }];
    const run = pusher.run();
    await new Promise((r) => setImmediate(r));
    await pusher.stop();
    await run;
    assert.equal(store.result('post-1', 'd1'), 'queued');
    assert.equal(store.notBefore('post-1', 'd1'), null, 'for the next engine at once');
  });
});
