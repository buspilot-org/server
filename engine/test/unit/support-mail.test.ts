/**
 * Emails to owners about support access (server#198): the texts, and the
 * mailer's order, retries and never-twice rule against an in-memory store.
 * What is queued for whom is decided by the database: pgTAP
 * 76_support_access_mails_test.sql and test/db/support-mail.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../../src/log.ts';
import { RETRY_DELAYS_S, SupportMailer } from '../../src/mail/support.ts';
import { supportMailText } from '../../src/mail/support-text.ts';
import type { MailMessage, MailResult, MailSender, SupportMail, SupportMailKind, SupportMailStore } from '../../src/mail/types.ts';
import { FakeClock } from '../replay/harness.ts';

const KINDS: SupportMailKind[] = ['started', 'extended', 'changed', 'ended', 'expired'];
const OFFICE = 'https://office.example.org';

function mail(over: Partial<SupportMail> = {}): SupportMail {
  return {
    id: '1', kind: 'started', attempts: 1, email: 'owner@example.org', operatorName: { ja: '北野デモ国際学校', en: 'Kitano Demo School' },
    timezone: 'Asia/Tokyo', actor: '山田 花子', grantedAt: new Date('2026-12-23T08:28:00Z'), validUntil: new Date('2026-12-30T08:28:00Z'), endedAt: null,
    ...over,
  };
}

describe('support access mails: text', () => {
  it('started: who, which operator, until when, what support may do, how to end it', () => {
    const { subject, text } = supportMailText(mail(), `${OFFICE}/`);
    assert.equal(subject, 'Buspilotの担当者が編集できるようになりました / The Buspilot team can now edit: Kitano Demo School');
    for (const part of [
      '山田 花子さんが、「北野デモ国際学校」の設定の編集をBuspilotの担当者に任せました。', '期限: 2026年12月30日(水) 17:28（日本標準時）',
      '担当者ができないこと: スタッフの招待や削除', '「今すぐ終える」', '同じ画面で確認できます',
      '山田 花子 has let the Buspilot team edit the settings of Kitano Demo School.', 'Until: Wednesday 30 December 2026, 17:28 (Japan Standard Time)',
      'The team can’t: invite or remove staff', '“End now” on the Support page in Buspilot Office (https://office.example.org/support)',
    ]) assert.ok(text.includes(part), part);
    assert.ok(text.indexOf('任せました') < text.indexOf('has let'), 'Japanese first');
  });

  it('extended and changed name the new end; ended the time it was ended; expired when it ran out', () => {
    const of = (over: Partial<SupportMail>): string => supportMailText(mail(over), OFFICE).text;
    assert.match(of({ kind: 'extended' }), /期間を延ばしました。\n新しい期限: 2026年12月30日[\s\S]*Extended until: Wednesday 30 December 2026, 17:28/);
    assert.match(of({ kind: 'changed' }), /期間を変えました。\n新しい期限: 2026年12月30日[\s\S]*New end: Wednesday 30 December 2026/);
    const ended = of({ kind: 'ended', endedAt: new Date('2026-12-24T00:05:00Z') });
    assert.match(ended, /終えた日時: 2026年12月24日\(木\) 09:05[\s\S]*Ended: Thursday 24 December 2026, 09:05/);
    assert.match(ended, /もう編集できません/);
    assert.match(of({ kind: 'expired' }), /期間が終わりました[\s\S]*終わった日時: 2026年12月30日[\s\S]*has run out/);
  });

  it('times are in the operator\'s time zone, also at midnight; an unknown zone falls back to UTC', () => {
    assert.match(supportMailText(mail({ timezone: 'Europe/Berlin' }), null).text, /Until: Wednesday 30 December 2026, 09:28 \(Central European Standard Time\)/);
    assert.match(supportMailText(mail({ validUntil: new Date('2026-12-30T15:00:00Z') }), null).text, /2026年12月31日\(木\) 00:00[\s\S]*Thursday 31 December 2026, 00:00/);
    assert.match(supportMailText(mail({ timezone: 'No/Where' }), null).text, /08:28 \(Coordinated Universal Time\)/);
  });

  it('without a known person, operator name or Office address; one language only', () => {
    const { subject, text } = supportMailText(mail({ actor: null, operatorName: {} }), null);
    assert.equal(subject, 'Buspilotの担当者が編集できるようになりました / The Buspilot team can now edit');
    assert.match(text, /^設定を、Buspilotの担当者が編集できるようになりました。/);
    assert.match(text, /^The Buspilot team can now edit the settings\.$/m);
    for (const kind of KINDS) {
      assert.ok(!/オーナーが|An owner/.test(supportMailText(mail({ kind, actor: null }), OFFICE).text), `${kind}: does not say an owner did it`);
    }
    assert.ok(!/undefined|null|「」/.test(text));
    assert.match(supportMailText(mail({ operatorName: { en: 'Two' } }), null).text, /「Two」の設定/);
  });

  it('every kind: the name rule (server#352), no codes, a name cannot add lines or headers', () => {
    const ja = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}「」『』（）、。・：]';
    const spaced = new RegExp(`${ja}[ \\u3000]+Buspilot|Buspilot(?: Office)?[ \\u3000]+${ja}`, 'u');
    for (const kind of KINDS) {
      const { subject, text } = supportMailText(mail({ kind, actor: 'A\r\nBcc: x@example.org', operatorName: { ja: '北\n野', en: 'Kit\r\nano' } }), OFFICE);
      const rest = text.replace('バスパイロット · Buspilot', '');
      assert.ok(!/バスパイロット|オフィス/.test(rest), kind);
      assert.ok(!spaced.test(subject) && !spaced.test(rest), kind);
      assert.ok(!/[\r\n]/.test(subject), kind);
      assert.ok(!/^Bcc:/m.test(text), kind);
      assert.ok(!/token|password|パスワード|コード/i.test(text), kind);
    }
  });
});

/** In-memory private.support_mail. */
class FakeStore implements SupportMailStore {
  readonly rows: { mail: SupportMail; state: string; waitS: number }[] = [];
  expiredRuns = 0;
  failFinish = false;
  add(...ids: string[]): void {
    for (const id of ids) this.rows.push({ mail: mail({ id, attempts: 0, email: `owner${id}@example.org` }), state: 'queued', waitS: 0 });
  }
  queueExpiredSupportMails(): Promise<void> { this.expiredRuns++; return Promise.resolve(); }
  claimSupportMail(): Promise<SupportMail | null> {
    const r = this.rows.find((x) => x.state === 'queued' && x.waitS === 0);
    if (!r) return Promise.resolve(null);
    r.state = 'sending';
    r.mail = { ...r.mail, attempts: r.mail.attempts + 1 };
    return Promise.resolve(r.mail);
  }
  finishSupportMail(id: string, state: string): Promise<void> {
    if (this.failFinish) return Promise.reject(new Error('connection lost'));
    this.#row(id).state = state;
    return Promise.resolve();
  }
  requeueSupportMail(id: string, afterS: number): Promise<void> {
    Object.assign(this.#row(id), { state: 'queued', waitS: afterS });
    return Promise.resolve();
  }
  /** The waits are over. */
  elapse(): void { for (const r of this.rows) r.waitS = 0; }
  get states(): string[] { return this.rows.map((r) => r.state); }
  #row(id: string): FakeStore['rows'][number] {
    const r = this.rows.find((x) => x.mail.id === id);
    assert.ok(r);
    return r;
  }
}

class FakeMail implements MailSender {
  readonly sent: MailMessage[] = [];
  next: (MailResult | Error)[] = [];
  gate: Promise<void> | null = null;
  async send(m: MailMessage): Promise<MailResult> {
    this.sent.push(m);
    await this.gate;
    const r = this.next.shift() ?? { outcome: 'sent' };
    if (r instanceof Error) throw r;
    return r;
  }
}

function setup(): { store: FakeStore; sender: FakeMail; mailer: SupportMailer; lines: string[] } {
  const store = new FakeStore();
  const sender = new FakeMail();
  const lines: string[] = [];
  const mailer = new SupportMailer({ store, sender, clock: new FakeClock(new Date('2026-12-23T08:30:00Z')), log: createLogger('debug', (l) => lines.push(l)), officeUrl: OFFICE });
  return { store, sender, mailer, lines };
}

describe('support access mails: sending', () => {
  it('sends each queued mail once, over several runs', async () => {
    const { store, sender, mailer } = setup();
    store.add('1', '2');
    await Promise.all([mailer.run(), mailer.run()]);
    await mailer.run();
    assert.deepEqual(sender.sent.map((m) => m.to), ['owner1@example.org', 'owner2@example.org']);
    assert.deepEqual(store.states, ['sent', 'sent']);
    assert.equal(store.expiredRuns, 2, 'grants that ran out are looked for in every run');
  });

  it('a refused mail waits longer each time and is given up after the last attempt', async () => {
    const { store, sender, mailer } = setup();
    store.add('1');
    const waits: number[] = [];
    for (let i = 0; i < RETRY_DELAYS_S.length + 3; i++) {
      sender.next = [{ outcome: 'retry', code: 'ECONNECTION CONN' }];
      await mailer.run();
      if (store.rows[0]?.state === 'queued') waits.push(store.rows[0].waitS);
      store.elapse();
    }
    assert.deepEqual(waits, [...RETRY_DELAYS_S]);
    assert.equal(sender.sent.length, RETRY_DELAYS_S.length + 1);
    assert.deepEqual(store.states, ['failed']);
    assert.ok(RETRY_DELAYS_S.reduce((a, b) => a + b, 0) < 3 * 86_400, 'all attempts fit before the database stops (3 days)');
  });

  it('a mail server that is down ends the run: the others keep their attempts', async () => {
    const { store, sender, mailer } = setup();
    store.add('1', '2');
    sender.next = [{ outcome: 'retry', code: 'ECONNECTION CONN' }];
    await mailer.run();
    assert.equal(sender.sent.length, 1);
    assert.equal(store.rows[1]?.mail.attempts, 0);
  });

  it('never again when the outcome is unknown, the sender throws, or the result cannot be stored', async () => {
    const { store, sender, mailer } = setup();
    store.add('1', '2', '3');
    sender.next = [{ outcome: 'unknown', code: 'ETIMEDOUT CONN' }, new Error('to owner2@example.org'), { outcome: 'failed', code: 'EENVELOPE 550 RCPT TO' }];
    await mailer.run();
    assert.equal(sender.sent.length, 1, 'an unknown outcome ends the run: the server may be stalling');
    await mailer.run();
    await mailer.run();
    assert.deepEqual(store.states, ['unknown', 'unknown', 'failed']);
    store.add('4');
    store.failFinish = true;
    await mailer.run();
    store.failFinish = false;
    store.elapse();
    await mailer.run();
    assert.equal(store.rows[3]?.state, 'sending');
    assert.equal(sender.sent.length, 4);
  });

  it('logs no address, name or text', async () => {
    const { store, sender, mailer, lines } = setup();
    store.add('1', '2', '3');
    sender.next = [{ outcome: 'sent' }, new Error('refused owner2@example.org'), { outcome: 'retry', code: 'EAUTH 535 AUTH PLAIN' }];
    await mailer.run();
    await mailer.run();
    assert.equal(lines.length, 3);
    assert.ok(!/@|山田|北野|Kitano/.test(lines.join('\n')), lines.join('\n'));
  });

  it('shutdown waits for the send in progress and claims no more', async () => {
    const { store, sender, mailer } = setup();
    store.add('1', '2');
    let open = (): void => undefined;
    sender.gate = new Promise((r) => { open = r; });
    void mailer.run();
    await new Promise((r) => setImmediate(r));
    const stopped = mailer.stop();
    open();
    await stopped;
    await mailer.run();
    assert.deepEqual(store.states, ['sent', 'queued']);
  });
});
