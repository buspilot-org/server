/**
 * News posts as push notifications (server#136).
 *
 * Office's "send notification" switch is `post.send_push`. Every
 * NEWS_POLL_SECONDS the engine:
 *
 * 1. takes the posts due for a push (`private.claim_post_pushes`): send_push
 *    on, published (`published_at` reached) within `maxAgeS`, not expired,
 *    not taken before. The database queues one delivery per device that
 *    lists the post in the rider app (same rules as the app's news query
 *    and RLS) and has a push target. A post is taken once, ever: edits never
 *    send it again.
 * 2. sends the queued deliveries (`private.post_deliveries_due`, which
 *    checks again that the post is due and the device still lists it). Each
 *    one is moved from queued to pending right before its first attempt, so
 *    several engines and restarts send it once (a retry after a network
 *    error can repeat it: FCM may have taken the first attempt).
 *
 * Retried with backoff in the run (2, 10, 30 s). A send that may still work
 * later (network, FCM unavailable, OAuth) is then queued again for
 * `requeueAfterS`, while the post is due (6 hours); only errors that will
 * not go away are final. UNREGISTERED clears the push token, as for alerts.
 * On shutdown a waiting retry is cut short and queued again for the next
 * engine. News has its own send slots, so a post to many phones never
 * delays arrival alerts. News pushes do not count as rider activity (the
 * 90-day purge): the operator sends them, the rider does nothing.
 *
 * Logs contain post and device IDs and results, never push targets or text.
 */
import type { Clock } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { Limiter } from './dispatcher.ts';
import { buildPostPayload } from './messages.ts';
import type { NewsStore, PostDelivery, PushSender, SendResult } from './types.ts';

export interface NewsConfig {
  /** Posts published longer ago than this are not pushed (engine down for long, backdated posts). */
  maxAgeS: number;
  /** Waits between send attempts (s); attempts = length + 1. */
  retryDelaysS: number[];
  /** Concurrent FCM requests for news (separate from alerts). */
  maxConcurrentSends: number;
  /** Deliveries loaded at a time. */
  batch: number;
  /** A send that may work later is queued again for this long (s) after the last retry. */
  requeueAfterS: number;
}

export const defaultNewsConfig: NewsConfig = {
  maxAgeS: 6 * 3600,
  retryDelaysS: [2, 10, 30],
  maxConcurrentSends: 4,
  batch: 500,
  requeueAfterS: 300,
};

export interface NewsMetrics {
  postsClaimed: number;
  newsSent: number;
  newsFailed: number;
  /** Not sent: the post expired or became too old before an attempt. */
  newsExpired: number;
  /** Queued again after a failure that may work later (or at shutdown). */
  newsRequeued: number;
  pushTokensCleared: number;
  lastRunAt: string | null;
}

type Outcome = 'taken' | 'sent' | 'expired' | 'invalid_token' | 'failed' | 'requeued';

export class NewsPusher {
  readonly #store: NewsStore;
  readonly #sender: PushSender;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #cfg: NewsConfig;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #limiter: Limiter;
  /** Push targets FCM rejected in this run, by device. */
  readonly #invalidTargets = new Map<string, string>();
  #running: Promise<void> | null = null;
  #stopping = false;
  /** Resolves on stop: cuts waiting retries short. */
  readonly #stopped: Promise<void>;
  #wake: () => void = () => undefined;
  /** Final failures by FCM code in this run; only the first of each code is logged. */
  readonly #failures = new Map<string, number>();
  readonly metrics: NewsMetrics = { postsClaimed: 0, newsSent: 0, newsFailed: 0, newsExpired: 0, newsRequeued: 0, pushTokensCleared: 0, lastRunAt: null };

  constructor(opts: { store: NewsStore; sender: PushSender; clock: Clock; log: Logger; config?: Partial<NewsConfig>; sleep?: (ms: number) => Promise<void> }) {
    this.#store = opts.store;
    this.#sender = opts.sender;
    this.#clock = opts.clock;
    this.#log = opts.log;
    this.#cfg = { ...defaultNewsConfig, ...opts.config };
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#limiter = new Limiter(this.#cfg.maxConcurrentSends);
    this.#stopped = new Promise((resolve) => { this.#wake = resolve; });
  }

  /** Takes new posts and sends what is queued. A run in progress is joined, not started twice. */
  run(): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    this.#running ??= this.#run().finally(() => { this.#running = null; });
    return this.#running;
  }

  /** As {@link run}, but a run in progress is followed by another: it may have taken its posts before the newest was there. */
  async runAgain(): Promise<void> {
    const now = this.#running;
    if (now) await now.catch(() => undefined);
    await this.run();
  }

  /** Shutdown: starts no more deliveries; resolves when the sends in progress are done. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#wake();
    await this.#running?.catch(() => undefined);
  }

  async #run(): Promise<void> {
    this.#invalidTargets.clear();
    this.#failures.clear();
    const taken = await this.#store.claimPostPushes(this.#cfg.maxAgeS);
    for (const t of taken) {
      this.metrics.postsClaimed++;
      this.#log.info('news post taken for push', { postId: t.postId, recipients: t.recipients });
    }
    const counts = new Map<Outcome, number>();
    while (!this.#stopping) {
      const due = await this.#store.loadPostDeliveries(this.#cfg.batch, this.#cfg.maxAgeS);
      const outcomes = await Promise.all(due.map((d) => this.#deliver(d)));
      for (const o of outcomes) counts.set(o, (counts.get(o) ?? 0) + 1);
      // Done when the last batch was not full, or nothing in it moved on
      // (another engine took them; a target that could not be cleared).
      if (due.length < this.#cfg.batch || outcomes.every((o) => o === 'taken' || o === 'requeued')) break;
    }
    if (counts.size > 0) {
      this.#log.info('news pushes done', { ...Object.fromEntries(counts), ...(this.#failures.size > 0 ? { failedCodes: [...this.#failures].map(([c, n]) => `${c}=${String(n)}`).join(' ') } : {}) });
    }
    this.metrics.lastRunAt = this.#clock.now().toISOString();
  }

  #due(d: PostDelivery, now: Date): boolean {
    if (d.expiresAt !== null && d.expiresAt <= now) return false;
    return now.getTime() - d.publishedAt.getTime() <= this.#cfg.maxAgeS * 1000;
  }

  async #deliver(d: PostDelivery): Promise<Outcome> {
    const fields = { postId: d.postId, deviceId: d.deviceId };
    // An object: TypeScript does not see the closure below set it.
    const claim = { started: false };
    try {
      for (let attempt = 0; ; attempt++) {
        const res = await this.#limiter.run(async (): Promise<SendResult | 'taken' | 'expired' | 'invalid_token'> => {
          if (!claim.started) {
            if (this.#stopping) return 'taken';
            // Queued → pending right before the first attempt: only one engine sends it.
            if (!(await this.#store.startPostDelivery(d.postId, d.deviceId))) return 'taken';
            claim.started = true;
          }
          const now = this.#clock.now();
          if (!this.#due(d, now)) return 'expired';
          if (this.#invalidTargets.get(d.deviceId) === d.pushToken) return 'invalid_token';
          return this.#sender.send({ target: d.pushToken, payload: buildPostPayload(d, now) });
        });
        if (res === 'taken') return 'taken';
        if (res === 'expired') {
          this.metrics.newsExpired++;
          await this.#finish(d, null, 'expired');
          return 'expired';
        }
        if (res === 'invalid_token') {
          await this.#finish(d, null, 'invalid_token');
          return 'invalid_token';
        }
        if (res.ok) {
          this.metrics.newsSent++;
          await this.#finish(d, this.#clock.now(), 'sent');
          // Per device at debug only: one post can go to thousands of phones.
          this.#log.debug('news push sent', fields);
          return 'sent';
        }
        if (res.invalidTarget) {
          this.metrics.newsFailed++;
          this.#invalidTargets.set(d.deviceId, d.pushToken);
          await this.#finish(d, null, 'invalid_token');
          try {
            await this.#store.clearPushToken(d.deviceId, d.pushToken);
            this.metrics.pushTokensCleared++;
          } catch (err) {
            this.#log.warn('clearing an invalid push token failed', { ...fields, error: errorMessage(err) });
          }
          this.#log.info('news push not sent: push target invalid, cleared', { ...fields, code: res.code });
          return 'invalid_token';
        }
        if (!res.retryable) {
          this.metrics.newsFailed++;
          await this.#finish(d, null, `failed: ${res.code}`);
          this.#logFailure(fields, res.code, attempt + 1);
          return 'failed';
        }
        const wait = this.#cfg.retryDelaysS[attempt];
        if (this.#stopping || wait === undefined) {
          // Not sent, may work later: queued again (at shutdown for the next engine at once).
          return await this.#requeue(d, this.#stopping ? 0 : this.#cfg.requeueAfterS);
        }
        await Promise.race([this.#sleep(Math.max(wait, res.retryAfterS ?? 0) * 1000), this.#stopped]);
        // Woken by stop (TypeScript cannot see the field change during the wait).
        if (this.#stopRequested()) return await this.#requeue(d, 0);
      }
    } catch (err) {
      this.#log.warn('news push failed', { ...fields, error: errorMessage(err) });
      // Never started: still queued, for the next run.
      return claim.started ? 'failed' : 'requeued';
    }
  }

  #stopRequested(): boolean {
    return this.#stopping;
  }

  async #requeue(d: PostDelivery, afterS: number): Promise<Outcome> {
    this.metrics.newsRequeued++;
    try {
      await this.#store.requeuePostDelivery(d.postId, d.deviceId, afterS > 0 ? new Date(this.#clock.now().getTime() + afterS * 1000) : null);
    } catch (err) {
      this.#log.warn('queueing a news push again failed', { postId: d.postId, deviceId: d.deviceId, error: errorMessage(err) });
    }
    return 'requeued';
  }

  /** The first final failure per FCM code and run is logged (an error: usually configuration); the rest are counted. */
  #logFailure(fields: Record<string, string>, code: string, attempts: number): void {
    const n = this.#failures.get(code) ?? 0;
    this.#failures.set(code, n + 1);
    if (n === 0) this.#log.error('news push failed', { ...fields, code, attempts });
  }

  async #finish(d: PostDelivery, sentAt: Date | null, result: string): Promise<void> {
    try {
      await this.#store.finishPostDelivery(d.postId, d.deviceId, sentAt, result);
    } catch (err) {
      this.#log.warn('storing a news push result failed', { postId: d.postId, deviceId: d.deviceId, result, error: errorMessage(err) });
    }
  }
}
