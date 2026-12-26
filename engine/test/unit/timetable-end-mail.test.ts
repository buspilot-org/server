/**
 * Emails to owners about timetables that end soon (server#521): the text, and
 * that TimetableEndMailer uses its own outbox. Order, retries and the
 * never-twice rule are the shared OutboxMailer's: support-mail.test.ts. Which
 * timetables and who is told is decided by the database: pgTAP
 * 99_timetable_ends_mail_test.sql and test/db/timetable-end-mail.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../../src/log.ts';
import { TimetableEndMailer } from '../../src/mail/timetable-end.ts';
import { timetableEndMailText } from '../../src/mail/timetable-end-text.ts';
import type { MailMessage, MailResult, TimetableEndMail, TimetableEndMailStore } from '../../src/mail/types.ts';
import { FakeClock } from '../replay/harness.ts';

const OFFICE = 'https://office.example.org';

function mail(over: Partial<TimetableEndMail> = {}): TimetableEndMail {
  return {
    id: '1', kind: 'ending', attempts: 1, email: 'owner@example.org', operatorName: { ja: '北野デモ国際学校', en: 'Kitano Demo School' },
    ends: [
      { route: { ja: '北線', en: 'North line' }, lastDay: '2027-03-19', whole: false },
      { route: { ja: '南線' }, lastDay: '2027-03-31', whole: true },
    ], ...over,
  };
}

describe('timetable end mails: text', () => {
  it('which routes, their last days, what then happens and what to do', () => {
    const { subject, text } = timetableEndMailText(mail(), `${OFFICE}/`);
    assert.equal(subject, '時刻表がまもなく終わります / A timetable ends soon: Kitano Demo School');
    for (const part of [
      '「北野デモ国際学校」の時刻表が、まもなく終わります。', '\n- 北線: 2027年3月19日(金)（一部の便）\n- 南線: 2027年3月31日(水)\n',
      'これらの便は走りません。', 'Buspilot Office（https://office.example.org）の「今日の運行」か「時刻表」のページで延長してください。', '何もする必要はありません',
      'The timetable of Kitano Demo School ends soon.', '\n- North line: Friday 19 March 2027 (some trips)\n- 南線: Wednesday 31 March 2027\n',
      'these trips no longer run', 'in Buspilot Office (https://office.example.org), on the Today or the Schedule page.', 'there is nothing to do', 'owner@example.org',
    ]) assert.ok(text.includes(part), part);
    assert.ok(text.indexOf('終わります') < text.indexOf('ends soon'), 'Japanese first');
  });

  it('never throws, or the mail would be lost: no names, no address of Office, a date it cannot read', () => {
    const { subject, text } = timetableEndMailText(mail({ operatorName: {}, ends: [{ route: {}, lastDay: 'x', whole: true }] }), null);
    assert.equal(subject, '時刻表がまもなく終わります / A timetable ends soon');
    assert.match(text, /^時刻表が、まもなく終わります。[\s\S]*- 名前のない路線: 不明[\s\S]*The timetable ends soon\.[\s\S]*- Route without a name: unknown/);
    assert.ok(!/undefined|null/.test(text));
  });

  it('names cannot add lines or headers; the name rule (server#352)', () => {
    const { subject, text } = timetableEndMailText(mail({ operatorName: { ja: '北\n野', en: 'Kit\r\nBcc: x@example.org' }, ends: [{ route: { ja: 'A\r\nBcc: y@example.org' }, lastDay: '2027-03-31', whole: true }] }), OFFICE);
    assert.ok(!/[\r\n]/.test(subject));
    assert.ok(!/^Bcc:/m.test(text));
    assert.ok(!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}、。] Buspilot|Buspilot(?: Office)? [\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text));
  });
});

describe('timetable end mails: outbox', () => {
  it('queues what is due, sends, stores each result; no address or name in the log', async () => {
    const calls: string[] = [];
    const queue = [mail({ id: '1' }), mail({ id: '2', email: 'two@example.org' }), mail({ id: '3' })];
    const store: TimetableEndMailStore = {
      queueTimetableEndMails: () => { calls.push('queue'); return Promise.resolve(); },
      claimTimetableEndMail: () => Promise.resolve(queue.shift() ?? null),
      finishTimetableEndMail: (id, state) => { calls.push(`finish ${id} ${state}`); return Promise.resolve(); },
      requeueTimetableEndMail: (id, afterS) => { calls.push(`requeue ${id} ${String(afterS)}`); return Promise.resolve(); },
    };
    const sent: MailMessage[] = [];
    const results: MailResult[] = [{ outcome: 'sent' }, { outcome: 'failed', code: '550' }, { outcome: 'retry', code: 'ECONNECTION CONN' }];
    const sender = { send: (m: MailMessage): Promise<MailResult> => { sent.push(m); return Promise.resolve(results.shift() ?? { outcome: 'sent' }); } };
    const lines: string[] = [];
    const mailer = new TimetableEndMailer({ store, sender, clock: new FakeClock(new Date('2027-03-01T00:00:00Z')), log: createLogger('debug', (l) => lines.push(l)), officeUrl: OFFICE });
    await mailer.run();
    assert.deepEqual(calls, ['queue', 'finish 1 sent', 'finish 2 failed', 'requeue 3 60']);
    assert.deepEqual(sent.map((m) => m.to), ['owner@example.org', 'two@example.org', 'owner@example.org']);
    assert.ok(lines.some((l) => l.includes('timetable end mail sent')));
    assert.ok(!/example\.org|Kitano|北/.test(lines.join('\n')));
  });
});
