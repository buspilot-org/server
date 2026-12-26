import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildCrewNoticePayload, buildCrewShiftPayload, CrewPusher } from '../../src/alerts/crew.ts';
import type { CrewNoticePush, CrewPushStore, CrewShiftPush, SendResult } from '../../src/alerts/types.ts';
import { silentLogger } from '../../src/log.ts';
import { FakeClock, FakeSender } from '../replay/harness.ts';
import { atEveryStep } from '../replay/steps.ts';

const push = (n: number, over: Partial<CrewNoticePush> = {}): CrewNoticePush => ({
  noticeId: `n${String(n)}`, sessionId: `s${String(n)}`, operatorId: 'op', pushToken: `t${String(n)}`, language: 'ja', attempts: 1, ...over,
});

const shiftPush = (n: number, over: Partial<CrewShiftPush> = {}): CrewShiftPush => ({
  pushId: `p${String(n)}`, kind: 'plan', sessionId: `s${String(n)}`, operatorId: 'op', pushToken: `t${String(n)}`, language: 'ja', attempts: 1, ttlS: 3000, ...over,
});

class Store implements CrewPushStore {
  batches: CrewNoticePush[][];
  shifts: CrewShiftPush[] = [];
  queueFails = false;
  readonly done: string[] = [];
  readonly cleared: string[] = [];
  claims = 0;
  constructor(...batches: CrewNoticePush[][]) { this.batches = batches; }
  claimCrewNoticePushes(): Promise<CrewNoticePush[]> { this.claims++; return Promise.resolve(this.batches.shift() ?? []); }
  finishCrewNoticePush(n: string, s: string, result: string, retry: number | null): Promise<void> {
    this.done.push(`${n}/${s} ${result}${retry === null ? '' : ` ${String(retry)}`}`);
    return Promise.resolve();
  }
  queueCrewShiftPushes(): Promise<void> { return this.queueFails ? Promise.reject(new Error('no database')) : Promise.resolve(); }
  claimCrewShiftPushes(): Promise<CrewShiftPush[]> { return Promise.resolve(this.shifts.splice(0)); }
  finishCrewShiftPush(p: string, s: string, result: string, retry: number | null): Promise<void> { return this.finishCrewNoticePush(p, s, result, retry); }
  clearCrewPushToken(s: string, t: string): Promise<void> { this.cleared.push(`${s}/${t}`); return Promise.resolve(); }
}

function setup(store: Store, script: SendResult[] = []): { pusher: CrewPusher; sender: FakeSender } {
  const sender = new FakeSender(new FakeClock(new Date('2026-12-24T00:00:00Z')));
  sender.script = script;
  return { sender, pusher: new CrewPusher({ store, sender, log: silentLogger }) };
}

describe('pushes to the crew (server#425)', () => {
  it('says that a notice came, in the phone\'s language, without a sound of its own', () => {
    const ja = buildCrewNoticePayload(push(1));
    assert.equal(ja.notification.body, '事務所からお知らせがあります。');
    assert.equal(buildCrewNoticePayload(push(1, { language: 'en-GB' })).notification.body, 'There is a notice from the office.');
    assert.deepEqual(ja.data, { v: '1', type: 'crew_notice', notice_id: 'n1', operator_id: 'op' });
    assert.deepEqual(ja.android.notification, { channel_id: 'office_notices', tag: 'crew_notice' });
    assert.equal(ja.android.priority, 'NORMAL');
  });

  it('sends each claimed push once and stores the outcome', async () => {
    const store = new Store([push(1), push(2)]);
    const { pusher, sender } = setup(store);
    await pusher.run();
    assert.deepEqual(sender.sent.map((m) => m.target).sort(), ['t1', 't2']);
    assert.deepEqual(store.done.sort(), ['n1/s1 sent', 'n2/s2 sent']);
  });

  it('retries later what may work later, three times', async () => {
    const down: SendResult = { ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false };
    const store = new Store([push(1)], [push(1, { attempts: 3 })], [push(1, { attempts: 4 })]);
    const { pusher } = setup(store, [down, { ...down, retryAfterS: 2000 }, down]);
    await pusher.run();
    await pusher.run();
    await pusher.run();
    assert.deepEqual(store.done, ['n1/s1 retry 60', 'n1/s1 retry 2000', 'n1/s1 failed: UNAVAILABLE']);
  });

  it('removes a token FCM no longer knows', async () => {
    const store = new Store([push(1)]);
    const { pusher } = setup(store, [{ ok: false, code: 'UNREGISTERED', retryable: false, invalidTarget: true }]);
    await pusher.run();
    assert.deepEqual(store.done, ['n1/s1 invalid_token']);
    assert.deepEqual(store.cleared, ['s1/t1']);
  });

  it('asked again during a run, looks once more; stopped, starts nothing', async () => {
    const store = new Store([push(1)], [push(2)]);
    const { pusher, sender } = setup(store);
    await Promise.all([pusher.run(), pusher.run(), pusher.run()]);
    assert.equal(store.claims, 2);
    assert.equal(sender.sent.length, 2);
    await pusher.stop();
    await pusher.run();
    assert.equal(store.claims, 2);
  });

  it('reminder and plan change say only what kind of news there is, silently (server#467)', () => {
    const reminder = buildCrewShiftPayload(shiftPush(1, { kind: 'reminder' }));
    assert.equal(reminder.notification.body, '次の乗務が近づいています。時間はアプリで確認できます。');
    assert.deepEqual(reminder.data, { v: '1', type: 'shift_reminder', operator_id: 'op' });
    assert.deepEqual(reminder.android, { priority: 'HIGH', ttl: '3000s', notification: { channel_id: 'office_notices', tag: 'shift_reminder' } });
    const plan = buildCrewShiftPayload(shiftPush(1, { language: 'en' }));
    assert.equal(plan.notification.body, 'Your planned shifts have changed. The app shows what is new.');
    assert.deepEqual(plan.data, { v: '1', type: 'plan_change', operator_id: 'op' });
    assert.equal(plan.android.priority, 'NORMAL');
    for (const p of [reminder, plan]) {
      assert.equal(p.apns.payload.aps.sound, undefined);
      assert.ok(!/\d/.test(p.notification.title + p.notification.body), 'no time of day');
    }
  });

  it('sends both sorts in one run; a shift push is retried and its dead target removed the same way', async () => {
    const store = new Store([push(1)]);
    store.shifts = [shiftPush(2)];
    const { pusher, sender } = setup(store);
    await pusher.run();
    assert.deepEqual(sender.sent.map((m) => m.target).sort(), ['t1', 't2']);
    assert.deepEqual(store.done.sort(), ['n1/s1 sent', 'p2/s2 sent']);
    store.shifts = [shiftPush(3)];
    sender.script = [{ ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false }];
    await pusher.run();
    store.shifts = [shiftPush(4)];
    sender.script = [{ ok: false, code: 'UNREGISTERED', retryable: false, invalidTarget: true }];
    await pusher.run();
    assert.deepEqual(store.done.slice(2), ['p3/s3 retry 60', 'p4/s4 invalid_token']);
    assert.deepEqual(store.cleared, ['s4/t4']);
  });

  it('a failure with the planned shifts does not hold up the notices', async () => {
    const store = new Store([push(1)]);
    store.queueFails = true;
    const { pusher } = setup(store);
    await assert.rejects(pusher.run(), /no database/);
    assert.deepEqual(store.done, ['n1/s1 sent']);
  });
});

describe('a run of the crew pushes that is asked for during another', () => {
  it('is never lost, at whatever moment it comes', async () => {
    const store = new Store();
    const { pusher, sender } = setup(store);
    await atEveryStep({
      start: () => pusher.run(),
      ask: async (steps) => {
        store.batches.push([push(steps)]);
        await pusher.run();
        assert.equal(sender.sent.at(-1)?.target, `t${String(steps)}`);
      },
    });
  });
});
