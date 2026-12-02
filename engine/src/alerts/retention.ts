/**
 * Warning before the 90-day purge (server#99).
 *
 * About 7 days before the daily purge removes an unused rider device (and
 * its follows and memberships), the engine sends it one push: your followed
 * stops will be removed on <date>; open Buspilot to keep them. The database
 * decides who is due (`private.retention_warnings_due`: a push token, at
 * least one follow or membership, daytime in the operator's time zone, not
 * warned in this period) and records the claim; the engine sends. Run every
 * hour.
 *
 * Each warning is claimed before it is sent (`device.retention_warned_at`),
 * so several engine processes send it once. A send that may work later
 * (network, FCM unavailable) releases the claim and is tried at the next run;
 * a target FCM rejects clears the push token (no warning then). Warnings do
 * not count as activity. Logs contain device IDs and results, never push
 * targets.
 */
import type { Clock } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { buildRetentionWarningPayload } from './messages.ts';
import type { PushSender, RetentionStore } from './types.ts';

export interface RetentionMetrics {
  warningsSent: number;
  warningsFailed: number;
  lastRunAt: string | null;
}

export class RetentionWarner {
  readonly #store: RetentionStore;
  readonly #sender: PushSender;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #limit: number;
  readonly metrics: RetentionMetrics = { warningsSent: 0, warningsFailed: 0, lastRunAt: null };
  #running: Promise<void> | null = null;
  #stopping = false;

  constructor(opts: { store: RetentionStore; sender: PushSender; clock: Clock; log: Logger; limit?: number }) {
    this.#store = opts.store;
    this.#sender = opts.sender;
    this.#clock = opts.clock;
    this.#log = opts.log;
    this.#limit = opts.limit ?? 500;
  }

  /** Sends the warnings due now, one after another. A run in progress is joined, not started twice. */
  run(): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    this.#running ??= this.#run().finally(() => { this.#running = null; });
    return this.#running;
  }

  /** Shutdown: claims no more warnings; resolves when the current send is done. */
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#running?.catch(() => undefined);
  }

  async #run(): Promise<void> {
    const due = await this.#store.loadRetentionWarnings(this.#limit);
    for (const w of due) {
      if (this.#stopping) return;
      try {
        // Built before the claim: a message that cannot be built (a bad time
        // zone) must not use up the warning.
        const payload = buildRetentionWarningPayload(w, this.#clock.now());
        const mark = await this.#store.claimRetentionWarning(w.deviceId, w.lastSeenKey);
        if (mark === null) continue; // Another process, or the device was active meanwhile.
        const res = await this.#sender.send({ target: w.pushToken, payload });
        if (res.ok) {
          this.metrics.warningsSent++;
          this.#log.info('retention warning sent', { deviceId: w.deviceId });
          continue;
        }
        this.metrics.warningsFailed++;
        if (res.invalidTarget) {
          await this.#store.clearPushToken(w.deviceId, w.pushToken);
          this.#log.info('retention warning not sent: push target invalid, cleared', { deviceId: w.deviceId, code: res.code });
        } else if (res.retryable) {
          await this.#store.releaseRetentionWarning(w.deviceId, mark);
          this.#log.warn('retention warning send failed, retried later', { deviceId: w.deviceId, code: res.code });
        } else {
          this.#log.error('retention warning send failed', { deviceId: w.deviceId, code: res.code });
        }
      } catch (err) {
        this.#log.warn('retention warning failed', { deviceId: w.deviceId, error: errorMessage(err) });
      }
    }
    this.metrics.lastRunAt = this.#clock.now().toISOString();
  }
}
