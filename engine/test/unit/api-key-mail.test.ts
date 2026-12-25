/**
 * Emails to owners about keys of the public API (server#451): the texts, and
 * that ApiKeyMailer uses its own outbox. Order, retries and the never-twice
 * rule are the shared OutboxMailer's: support-mail.test.ts. What is queued
 * for whom is decided by the database: pgTAP 93_api_keys_test.sql and
 * test/db/api-key-mail.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../../src/log.ts';
import { ApiKeyMailer } from '../../src/mail/api-key.ts';
import { apiKeyMailText } from '../../src/mail/api-key-text.ts';
import type { ApiKeyMail, ApiKeyMailKind, ApiKeyMailStore, ApiPermission, MailMessage, MailResult } from '../../src/mail/types.ts';
import { FakeClock } from '../replay/harness.ts';

const KINDS: ApiKeyMailKind[] = ['made', 'replaced', 'widened', 'ending'];
const OFFICE = 'https://office.example.org';

function mail(over: Partial<ApiKeyMail> = {}): ApiKeyMail {
  return {
    id: '1', kind: 'made', added: [], attempts: 1, email: 'owner@example.org', operatorName: { ja: '北野デモ国際学校', en: 'Kitano Demo School' },
    timezone: 'Asia/Tokyo', actor: '山田 花子', keyName: '案内板', keyPrefix: 'bpk_0a1b2c3d', permissions: ['trips:read'], allRoutes: true,
    expiresAt: new Date('2027-12-30T08:28:00Z'), endedAt: null, oldKeyUntil: null, ...over,
  };
}

describe('API key mails: text', () => {
  it('made: who, which key and operator, what it can do, until when, what to do', () => {
    const { subject, text } = apiKeyMailText(mail(), `${OFFICE}/`);
    assert.equal(subject, 'APIキーが作られました / New API key: Kitano Demo School');
    for (const part of [
      '山田 花子さんが、「北野デモ国際学校」のAPIキー「案内板」を作りました。', 'キーの先頭: bpk_0a1b2c3d', '期限: 2027年12月30日(木) 17:28（日本標準時）',
      '対象の路線: すべて（これから作る路線も）', '- 運行・停留所・時刻・遅れを読む', '心当たりがないときは、Buspilot Office（https://office.example.org）で',
      '山田 花子 has made the API key “案内板” of Kitano Demo School.', 'Ends: Thursday 30 December 2027, 17:28 (Japan Standard Time)',
      'Routes: all (also later ones)', '- read trips, stops, times and delays', 'end the key in Buspilot Office (https://office.example.org).',
    ]) assert.ok(text.includes(part), part);
    assert.ok(text.indexOf('作りました') < text.indexOf('has made'), 'Japanese first');
  });

  it('replaced: until when the old key works, or that it no longer does', () => {
    const later = apiKeyMailText(mail({ kind: 'replaced', oldKeyUntil: new Date(Date.now() + 7 * 86_400_000) }), OFFICE).text;
    assert.match(later, /古いキーが使える期限: 20\d\d年[\s\S]*The old key works until: \w+day /);
    const now = apiKeyMailText(mail({ kind: 'replaced', oldKeyUntil: new Date(Date.now() - 1000) }), OFFICE).text;
    assert.match(now, /古いキーは、もう使えません。[\s\S]*The old key no longer works\./);
  });

  it('widened: names what is new, apart from everything the key can do', () => {
    const { subject, text } = apiKeyMailText(mail({ kind: 'widened', added: ['notices:publish', 'routes'], permissions: ['trips:read', 'notices:publish'], allRoutes: false }), null);
    assert.equal(subject, 'APIキーでできることが増えました / An API key can do more: Kitano Demo School');
    assert.match(text, /増えたこと:\n- お知らせを公開する（確認なしで利用者に届きます）\n- 対象の路線が増えました\n\n/);
    assert.match(text, /New:\n- publish notices \(they reach riders without a check\)\n- it covers more routes\n\n/);
    assert.match(text, /対象の路線: 選んだ路線だけ[\s\S]*Routes: only the chosen ones/);
  });

  it('ending: when, and what to do; no end is said too', () => {
    const { text } = apiKeyMailText(mail({ kind: 'ending', actor: null }), OFFICE);
    assert.match(text, /^「北野デモ国際学校」のAPIキー「案内板」は、まもなく使えなくなります。/);
    assert.match(text, /期限を延ばすか、新しいキーに替えてください[\s\S]*set a later end or replace the key in Buspilot Office/);
    assert.ok(!/心当たりがない|did not expect/.test(text));
    assert.match(apiKeyMailText(mail({ expiresAt: null }), null).text, /期限: なし[\s\S]*Ends: none/);
  });

  it('sent late: a key that ended since, a permission taken away since', () => {
    for (const over of [{ endedAt: new Date() }, { expiresAt: new Date(Date.now() - 1000) }]) {
      const { text } = apiKeyMailText(mail(over), OFFICE);
      assert.match(text, /もう使えません。[\s\S]*This key has ended since\. It no longer works\./);
      assert.ok(!/心当たりがない|did not expect/.test(text));
    }
    const { text } = apiKeyMailText(mail({ kind: 'widened', added: ['notices:publish'] }), null);
    assert.match(text, /公開する（確認なしで利用者に届きます）（今はできません）[\s\S]*without a check\) \(no longer\)/);
  });

  it('never throws, or the mail would be lost: a permission newer than the engine, a date it cannot read', () => {
    const { text } = apiKeyMailText(mail({ kind: 'widened', added: ['stops:read' as ApiPermission], permissions: ['trips:read', 'stops:read' as ApiPermission], expiresAt: new Date(NaN) }), null);
    assert.match(text, /New:\n- stops:read\n/);
    assert.match(text, /期限: 不明[\s\S]*Ends: unknown/);
  });

  it('every kind: without a known person or operator name; the name rule (server#352); names cannot add lines or headers', () => {
    const ja = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}「」『』（）、。・：]';
    const spaced = new RegExp(`${ja}[ \\u3000]+Buspilot|Buspilot(?: Office)?[ \\u3000]+${ja}`, 'u');
    for (const kind of KINDS) {
      const bare = apiKeyMailText(mail({ kind, actor: null, operatorName: {} }), null);
      assert.ok(!/undefined|null|「」|さんが/.test(bare.subject + bare.text), kind);
      const { subject, text } = apiKeyMailText(mail({ kind, actor: 'A\r\nBcc: x@example.org', keyName: 'K\r\nBcc: y@example.org', operatorName: { ja: '北\n野', en: 'Kit\r\nano' } }), OFFICE);
      const rest = text.replace('バスパイロット · Buspilot', '');
      assert.ok(!/バスパイロット|オフィス/.test(rest), kind);
      assert.ok(!spaced.test(subject) && !spaced.test(rest), kind);
      assert.ok(!/[\r\n]/.test(subject), kind);
      assert.ok(!/^Bcc:/m.test(text), kind);
    }
  });
});

describe('API key mails: sending', () => {
  it('queues reminders, sends each mail once, tries a refused one again, logs no address or name', async () => {
    const calls: string[] = [];
    const queue = [mail({ id: '1' }), mail({ id: '2' })];
    const store: ApiKeyMailStore = {
      queueEndingApiKeyMails: () => { calls.push('queue'); return Promise.resolve(); },
      claimApiKeyMail: () => Promise.resolve(queue.shift() ?? null),
      finishApiKeyMail: (id, state) => { calls.push(`finish ${id} ${state}`); return Promise.resolve(); },
      requeueApiKeyMail: (id, afterS) => { calls.push(`requeue ${id} ${String(afterS)}`); return Promise.resolve(); },
    };
    const sent: MailMessage[] = [];
    const results: MailResult[] = [{ outcome: 'sent' }, { outcome: 'retry', code: 'ECONNECTION CONN' }];
    const sender = { send: (m: MailMessage): Promise<MailResult> => { sent.push(m); return Promise.resolve(results.shift() ?? { outcome: 'sent' }); } };
    const lines: string[] = [];
    const mailer = new ApiKeyMailer({ store, sender, clock: new FakeClock(new Date('2026-12-25T08:30:00Z')), log: createLogger('debug', (l) => lines.push(l)), officeUrl: OFFICE });
    await mailer.run();
    assert.deepEqual(calls, ['queue', 'finish 1 sent', 'requeue 2 60']);
    assert.equal(sent.length, 2);
    assert.match(lines.join('\n'), /API key mail sent[\s\S]*API key mail not sent, tried again later/);
    assert.ok(!/@|山田|北野|Kitano|案内板|bpk_/.test(lines.join('\n')), lines.join('\n'));
  });
});
