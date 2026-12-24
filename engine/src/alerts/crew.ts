/**
 * Pushes to the crew (server#425, migration 20270304130000_crew_notices.sql):
 * "there is a notice from the office", never its text, which can show on a
 * locked phone.
 *
 * The database claims what to send (private.claim_crew_notice_pushes): each
 * notice once per sign-in, unread, never to someone on an open shift. Run on
 * LISTEN buspilot_crew and on a timer, which also brings what waited for the
 * end of a shift.
 */
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { languageOf } from './messages.ts';
import type { CrewNoticePush, CrewPushStore, PushPayload, PushSender } from './types.ts';

/** Android notification channel; the crew app creates it, without a sound. */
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
    this.#running = (async () => {
      do {
        this.#again = false;
        await this.#run();
      } while (this.#askedAgain());
    })().finally(() => { this.#running = null; });
    return this.#running;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#running?.catch(() => undefined);
  }

  #askedAgain(): boolean {
    return this.#again && !this.#stopping;
  }

  async #run(): Promise<void> {
    for (;;) {
      const due = await this.#store.claimCrewNoticePushes(BATCH, MAX_AGE_S);
      const queue = [...due];
      await Promise.all(Array.from({ length: CONCURRENT }, async () => {
        for (let p = queue.shift(); p !== undefined; p = queue.shift()) await this.#send(p);
      }));
      if (due.length < BATCH || this.#stopping) return;
    }
  }

  async #send(p: CrewNoticePush): Promise<void> {
    const fields = { noticeId: p.noticeId };
    try {
      // Claimed but not sent yet at shutdown: for the next engine.
      if (this.#stopping) {
        await this.#store.finishCrewNoticePush(p.noticeId, p.sessionId, 'retry', 0);
        return;
      }
      const res = await this.#sender.send({ target: p.pushToken, payload: buildCrewNoticePayload(p) });
      if (res.ok) {
        this.metrics.sent++;
        await this.#store.finishCrewNoticePush(p.noticeId, p.sessionId, 'sent', null);
        return;
      }
      const wait = RETRY_S[p.attempts - 1];
      if (res.invalidTarget) {
        this.metrics.failed++;
        await this.#store.finishCrewNoticePush(p.noticeId, p.sessionId, 'invalid_token', null);
        await this.#store.clearCrewPushToken(p.sessionId, p.pushToken);
      } else if (res.retryable && wait !== undefined) {
        this.metrics.retried++;
        await this.#store.finishCrewNoticePush(p.noticeId, p.sessionId, 'retry', Math.max(wait, res.retryAfterS ?? 0));
      } else {
        this.metrics.failed++;
        await this.#store.finishCrewNoticePush(p.noticeId, p.sessionId, `failed: ${res.code}`, null);
        this.#log.error('crew push failed', { ...fields, code: res.code, attempts: p.attempts });
      }
    } catch (err) {
      this.#log.warn('crew push failed', { ...fields, error: errorMessage(err) });
    }
  }
}
