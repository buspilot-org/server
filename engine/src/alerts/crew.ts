/**
 * Pushes to the crew: "there is a notice from the office" (server#425,
 * migration 20270304130000_crew_notices.sql), "a shift is coming up" and "your
 * plan changed" (server#467, migration 20270307100000_shift_pushes.sql). They
 * can show on a locked phone, so they only say what kind of news there is:
 * never a notice's text, a time, a name, a bus or a route.
 *
 * The database decides what is due and claims it: each news once per sign-in,
 * never to someone on an open shift. Run on LISTEN buspilot_crew and on a
 * timer, which also brings what waited for the end of a shift, for more
 * changes or for the morning.
 */
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { languageOf } from './messages.ts';
import type { CrewNoticePush, CrewPushStore, CrewShiftPush, PushPayload, PushSender } from './types.ts';

/** Android notification channel; the crew app creates it, without a sound. One for all kinds: an app that does not know a channel gets one with sound. */
export const CREW_CHANNEL = 'office_notices';
/** Notices older than this are not pushed any more (s). */
const MAX_AGE_S = 24 * 3600;
const BATCH = 200;
/** Waits before the next attempt (s); attempts = length + 1. */
const RETRY_S = [60, 300, 900];
const CONCURRENT = 4;

const TEXT = {
  ja: { title: 'Buspilot Crew', body: '事務所からお知らせがあります。' },
  en: { title: 'Buspilot Crew', body: 'There is a notice from the office.' },
} as const;

export function buildCrewNoticePayload(p: CrewNoticePush): PushPayload {
  // One tag: a second notice replaces the first notification.
  const tag = 'crew_notice';
  return {
    data: { v: '1', type: 'crew_notice', notice_id: p.noticeId, operator_id: p.operatorId },
    notification: TEXT[languageOf(p.language)],
    android: { priority: 'NORMAL', ttl: `${String(MAX_AGE_S)}s`, notification: { channel_id: CREW_CHANNEL, tag } },
    apns: { headers: { 'apns-priority': '5', 'apns-collapse-id': tag }, payload: { aps: { 'thread-id': tag } } },
  };
}

const SHIFT_TEXT = {
  reminder: {
    ja: { title: 'Buspilot Crew', body: '次の乗務が近づいています。時間はアプリで確認できます。' },
    en: { title: 'Buspilot Crew', body: 'You have a shift coming up. The app shows when.' },
  },
  plan: {
    ja: { title: 'Buspilot Crew', body: '乗務の予定が変わりました。アプリで確認できます。' },
    en: { title: 'Buspilot Crew', body: 'Your planned shifts have changed. The app shows what is new.' },
  },
} as const;

export function buildCrewShiftPayload(p: CrewShiftPush): PushPayload {
  const type = p.kind === 'reminder' ? 'shift_reminder' : 'plan_change';
  return {
    data: { v: '1', type, operator_id: p.operatorId },
    notification: SHIFT_TEXT[p.kind][languageOf(p.language)],
    android: {
      // A phone that sleeps gets NORMAL much later; a reminder is only of use in time. Still silent.
      priority: p.kind === 'reminder' ? 'HIGH' : 'NORMAL',
      ttl: `${String(p.ttlS)}s`,
      notification: { channel_id: CREW_CHANNEL, tag: type },
    },
    apns: { headers: { 'apns-priority': p.kind === 'reminder' ? '10' : '5', 'apns-collapse-id': type }, payload: { aps: { 'thread-id': type } } },
  };
}

/** One claimed push of either sort, and how to store what became of it. */
interface Claimed {
  sessionId: string;
  pushToken: string;
  attempts: number;
  payload: PushPayload;
  /** For the log. */
  fields: Record<string, string>;
  finish: (result: string, retryInS: number | null) => Promise<void>;
}

export class CrewPusher {
  readonly #store: CrewPushStore;
  readonly #sender: PushSender;
  readonly #log: Logger;
  #running: Promise<void> | null = null;
  #again = false;
  #stopping = false;
  readonly metrics = { sent: 0, failed: 0, retried: 0 };

  constructor(opts: { store: CrewPushStore; sender: PushSender; log: Logger }) {
    this.#store = opts.store;
    this.#sender = opts.sender;
    this.#log = opts.log;
  }

  /** Sends what is due. Asked during a run, it looks once more after it: that run may have read too early. */
  run(): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#runAll();
    return this.#running;
  }

  async #runAll(): Promise<void> {
    try {
      do {
        this.#again = false;
        await this.#run();
      } while (this.#askedAgain());
    } finally {
      // In the same step as the last look at #again: a call right after it must start a new run, not join this one.
      this.#running = null;
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#running?.catch(() => undefined);
  }

  #askedAgain(): boolean {
    return this.#again && !this.#stopping;
  }

  async #run(): Promise<void> {
    // One failing must not hold up the other.
    const done = await Promise.allSettled([
      this.#sendAll(() => this.#claimNotices()),
      this.#store.queueCrewShiftPushes().then(() => this.#sendAll(() => this.#claimShifts())),
    ]);
    const failed = done.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async #claimNotices(): Promise<Claimed[]> {
    return (await this.#store.claimCrewNoticePushes(BATCH, MAX_AGE_S)).map((p) => ({
      sessionId: p.sessionId, pushToken: p.pushToken, attempts: p.attempts, payload: buildCrewNoticePayload(p),
      fields: { noticeId: p.noticeId },
      finish: (result, retryInS) => this.#store.finishCrewNoticePush(p.noticeId, p.sessionId, result, retryInS),
    }));
  }

  async #claimShifts(): Promise<Claimed[]> {
    return (await this.#store.claimCrewShiftPushes(BATCH)).map((p) => ({
      sessionId: p.sessionId, pushToken: p.pushToken, attempts: p.attempts, payload: buildCrewShiftPayload(p),
      fields: { pushId: p.pushId, kind: p.kind },
      finish: (result, retryInS) => this.#store.finishCrewShiftPush(p.pushId, p.sessionId, result, retryInS),
    }));
  }

  async #sendAll(claim: () => Promise<Claimed[]>): Promise<void> {
    for (;;) {
      const due = await claim();
      const queue = [...due];
      await Promise.all(Array.from({ length: CONCURRENT }, async () => {
        for (let p = queue.shift(); p !== undefined; p = queue.shift()) await this.#send(p);
      }));
      if (due.length < BATCH || this.#stopping) return;
    }
  }

  async #send(p: Claimed): Promise<void> {
    try {
      // Claimed but not sent yet at shutdown: for the next engine.
      if (this.#stopping) {
        await p.finish('retry', 0);
        return;
      }
      const res = await this.#sender.send({ target: p.pushToken, payload: p.payload });
      if (res.ok) {
        this.metrics.sent++;
        await p.finish('sent', null);
        return;
      }
      const wait = RETRY_S[p.attempts - 1];
      if (res.invalidTarget) {
        this.metrics.failed++;
        await p.finish('invalid_token', null);
        await this.#store.clearCrewPushToken(p.sessionId, p.pushToken);
      } else if (res.retryable && wait !== undefined) {
        this.metrics.retried++;
        await p.finish('retry', Math.max(wait, res.retryAfterS ?? 0));
      } else {
        this.metrics.failed++;
        await p.finish(`failed: ${res.code}`, null);
        this.#log.error('crew push failed', { ...p.fields, code: res.code, attempts: p.attempts });
      }
    } catch (err) {
      this.#log.warn('crew push failed', { ...p.fields, error: errorMessage(err) });
    }
  }
}
