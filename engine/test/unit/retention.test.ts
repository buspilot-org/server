import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ActivityRecorder } from '../../src/alerts/activity.ts';
import { AlertDispatcher, defaultAlertConfig } from '../../src/alerts/dispatcher.ts';
import { buildRetentionWarningPayload, retentionWarningText } from '../../src/alerts/messages.ts';
import { RetentionWarner } from '../../src/alerts/retention.ts';
import type { RetentionStore, RetentionWarning, TripUpdate } from '../../src/alerts/types.ts';
import { buildCache, progressFromRow } from '../../src/core/cache.ts';
import { silentLogger } from '../../src/log.ts';
import { FakeClock, FakeSender, Scenario, subscription } from '../replay/harness.ts';
import { exampleRoute } from '../replay/routes.ts';

const DAY = 24 * 3600_000;

/** In-memory retention store: records calls. */
class FakeRetentionStore implements RetentionStore {
  touched: string[][] = [];
  failTouch = 0;
  due: RetentionWarning[] = [];
  /** device → mark, as device.retention_warned_at. */
  marks = new Map<string, string>();
  released: string[] = [];
  cleared: string[] = [];
  touchDevices(ids: readonly string[]): Promise<number> {
    if (this.failTouch > 0) {
      this.failTouch--;
      return Promise.reject(new Error('connection lost'));
    }
    this.touched.push([...ids]);
    return Promise.resolve(ids.length);
  }
  loadRetentionWarnings(): Promise<RetentionWarning[]> {
    return Promise.resolve(this.due.filter((w) => !this.marks.has(w.deviceId)));
  }
  claimRetentionWarning(deviceId: string): Promise<string | null> {
    if (this.marks.has(deviceId)) return Promise.resolve(null);
    const mark = `mark-${deviceId}`;
    this.marks.set(deviceId, mark);
    return Promise.resolve(mark);
  }
  releaseRetentionWarning(deviceId: string, mark: string): Promise<void> {
    if (this.marks.get(deviceId) === mark) this.marks.delete(deviceId);
    this.released.push(deviceId);
    return Promise.resolve();
  }
  clearPushToken(deviceId: string): Promise<void> {
    this.cleared.push(deviceId);
    return Promise.resolve();
  }
}

function warning(deviceId: string, language: string | null): RetentionWarning {
  // Removed by the purge at 03:17 JST on 10 December.
  return { deviceId, pushToken: `fid-${deviceId}`, language, lastSeenKey: '2026-09-10 18:00:00+00', removalAt: new Date('2026-12-09T18:17:00Z'), timezone: 'Asia/Tokyo' };
}

describe('delivered alerts count as activity', () => {
  it('notes devices and refreshes them in one batch per flush', async () => {
    const clock = new FakeClock(new Date('2026-12-02T09:00:00+09:00'));
    const store = new FakeRetentionStore();
    const a = new ActivityRecorder({ store, clock, log: silentLogger });
    a.record('d1');
    a.record('d2');
    a.record('d1');
    assert.equal(store.touched.length, 0, 'nothing written before the flush');
    await a.flush();
    assert.deepEqual(store.touched, [['d1', 'd2']]);
    await a.flush();
    assert.equal(store.touched.length, 1, 'an empty flush writes nothing');
  });

  it('sends a device at most once a day', async () => {
    const clock = new FakeClock(new Date('2026-12-02T09:00:00+09:00'));
    const store = new FakeRetentionStore();
    const a = new ActivityRecorder({ store, clock, log: silentLogger });
    a.record('d1');
    await a.flush();
    clock.set(new Date(clock.now().getTime() + 6 * 3600_000));
    a.record('d1');
    assert.equal(a.pendingCount, 0, 'throttled');
    clock.set(new Date(clock.now().getTime() + DAY));
    a.record('d1');
    await a.flush();
    assert.deepEqual(store.touched, [['d1'], ['d1']]);
  });

  it('keeps the devices of a failed flush for the next one', async () => {
    const clock = new FakeClock(new Date('2026-12-02T09:00:00+09:00'));
    const store = new FakeRetentionStore();
    store.failTouch = 1;
    const a = new ActivityRecorder({ store, clock, log: silentLogger });
    a.record('d1');
    await a.flush();
    assert.equal(a.pendingCount, 1);
    a.record('d1');
    await a.flush();
    assert.deepEqual(store.touched, [['d1']]);
  });

  it('the dispatcher records a device only when FCM accepted the alert', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }]));
    const cache = buildCache(await s.store.loadSnapshot());
    const entry = cache.instances.get('T1');
    assert.ok(entry);
    const clock = new FakeClock(new Date('2026-11-24T07:35:00+09:00'));
    const sender = new FakeSender(clock);
    sender.script = [{ ok: true }, { ok: false, code: 'SENDER_ID_MISMATCH', retryable: false, invalidTarget: false }];
    const recorded: string[] = [];
    s.store.subscriptions = [subscription('A', 4), subscription('B', 4)];
    const d = new AlertDispatcher({
      store: s.store, sender, clock, log: silentLogger, config: { ...defaultAlertConfig, staleAfterS: 120 },
      activity: { record: (id) => recorded.push(id) },
    });
    await d.reloadSubscriptions();
    const progress = { ...progressFromRow(entry.row, entry.instance), status: 'active' as const };
    progress.stops = progress.stops.map((x) => (x.sequence === 4 ? { ...x, state: 'upcoming' as const } : x));
    const update: TripUpdate = { instance: entry.instance, progress, etas: new Map([[4, new Date(clock.now().getTime() + 240_000)]]), fixAt: clock.now() };
    d.tripUpdated(update);
    await d.idle();
    assert.equal(sender.attempts.length, 2);
    assert.equal(recorded.length, 1, 'only the accepted alert counts');
    assert.match(recorded[0] ?? '', /^device-of-[AB]$/);
  });
});

describe('warning before the 90-day purge', () => {
  it('sends one warning per device and claims it first', async () => {
    const clock = new FakeClock(new Date('2026-12-02T10:00:00+09:00'));
    const store = new FakeRetentionStore();
    store.due = [warning('d1', 'ja'), warning('d2', 'en')];
    const sender = new FakeSender(clock);
    const w = new RetentionWarner({ store, sender, clock, log: silentLogger });
    await w.run();
    await w.run();
    assert.equal(sender.sent.length, 2, 'once each, also on the next run');
    assert.deepEqual(sender.sent.map((m) => m.target), ['fid-d1', 'fid-d2']);
    assert.equal(sender.sent[0]?.payload.data.type, 'retention_warning');
    assert.equal(w.metrics.warningsSent, 2);
  });

  it('skips a device another process claimed', async () => {
    const clock = new FakeClock(new Date('2026-12-02T10:00:00+09:00'));
    const store = new FakeRetentionStore();
    store.due = [warning('d1', 'ja')];
    store.claimRetentionWarning = () => Promise.resolve(null);
    const sender = new FakeSender(clock);
    await new RetentionWarner({ store, sender, clock, log: silentLogger }).run();
    assert.equal(sender.attempts.length, 0);
  });

  it('releases the claim when the send may work later, and tries again at the next run', async () => {
    const clock = new FakeClock(new Date('2026-12-02T10:00:00+09:00'));
    const store = new FakeRetentionStore();
    store.due = [warning('d1', 'ja')];
    const sender = new FakeSender(clock);
    sender.script = [{ ok: false, code: 'UNAVAILABLE', retryable: true, invalidTarget: false }];
    const w = new RetentionWarner({ store, sender, clock, log: silentLogger });
    await w.run();
    assert.deepEqual(store.released, ['d1']);
    assert.equal(sender.sent.length, 0);
    await w.run();
    assert.equal(sender.sent.length, 1);
  });

  it('clears an invalid push target and does not try again', async () => {
    const clock = new FakeClock(new Date('2026-12-02T10:00:00+09:00'));
    const store = new FakeRetentionStore();
    store.due = [warning('d1', 'ja')];
    const sender = new FakeSender(clock);
    sender.script = [{ ok: false, code: 'UNREGISTERED', retryable: false, invalidTarget: true }];
    const w = new RetentionWarner({ store, sender, clock, log: silentLogger });
    await w.run();
    await w.run();
    assert.deepEqual(store.cleared, ['d1']);
    assert.deepEqual(store.released, []);
    assert.equal(sender.attempts.length, 1);
  });

  it('does not use up the warning when the message cannot be built', async () => {
    const clock = new FakeClock(new Date('2026-12-02T10:00:00+09:00'));
    const store = new FakeRetentionStore();
    store.due = [{ ...warning('d1', 'ja'), timezone: 'Not/A_Zone' }, warning('d2', 'ja')];
    const sender = new FakeSender(clock);
    await new RetentionWarner({ store, sender, clock, log: silentLogger }).run();
    assert.equal(store.marks.has('d1'), false, 'not claimed');
    assert.deepEqual(sender.sent.map((m) => m.target), ['fid-d2'], 'the others are still sent');
  });

  it('joins a run in progress and claims nothing after stop', async () => {
    const clock = new FakeClock(new Date('2026-12-02T10:00:00+09:00'));
    const store = new FakeRetentionStore();
    store.due = [warning('d1', 'ja'), warning('d2', 'ja')];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sender = new FakeSender(clock);
    const send = sender.send.bind(sender);
    sender.send = async (msg) => { await gate; return send(msg); };
    const w = new RetentionWarner({ store, sender, clock, log: silentLogger });
    const first = w.run();
    assert.equal(w.run(), first, 'one run at a time');
    await new Promise((resolve) => setImmediate(resolve));
    const stopped = w.stop();
    release();
    await stopped;
    assert.deepEqual(sender.sent.map((m) => m.target), ['fid-d1'], 'the send in progress finishes; no new claim');
    assert.equal(store.marks.has('d2'), false);
    await w.run();
    assert.equal(sender.sent.length, 1, 'no runs after stop');
  });

  it('says when, in plain words, in Japanese or English', () => {
    const ja = retentionWarningText(warning('d1', 'ja'));
    assert.equal(ja.title, 'Buspilotの設定を残すには');
    assert.match(ja.body, /フォローしている停留所や参加している路線などの設定/);
    assert.match(ja.body, /12月10日に削除されます/);
    assert.match(ja.body, /12月9日までにBuspilotを開いてください/);
    const en = retentionWarningText(warning('d1', 'en-GB'));
    assert.equal(en.title, 'Keep your Buspilot settings');
    assert.match(en.body, /removed on 10 December/);
    assert.match(en.body, /open Buspilot by 9 December/);
    // No language: Japanese (as other messages).
    assert.equal(retentionWarningText(warning('d1', null)).title, ja.title);
  });

  it('is a normal-priority message on the trip changes channel, without positions or IDs other than the date', () => {
    const p = buildRetentionWarningPayload(warning('d1', 'en'), new Date('2026-12-02T01:00:00Z'));
    assert.deepEqual(p.data, { v: '1', type: 'retention_warning', removal_at: '2026-12-09T18:17:00.000Z' });
    assert.equal(p.android.priority, 'NORMAL');
    assert.equal(p.android.notification.channel_id, 'trip_changes');
    assert.equal(p.apns.headers['apns-priority'], '5');
  });
});
