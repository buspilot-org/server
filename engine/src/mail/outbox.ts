/**
 * Sends emails that the database has queued in an outbox table: about support
 * access (support.ts), about keys of the public API (api-key.ts) and about
 * timetables that end soon (timetable-end.ts).
 *
 * Every OWNER_MAIL_POLL_SECONDS (TIMETABLE_MAIL_POLL_SECONDS) the engine queues what is due by date and
 * sends what is due, one after another. Each mail is claimed before its send,
 * so several engines and restarts send it once. It is tried again only when
 * the mail server certainly did not take it, with growing waits; the database
 * stops after 3 days. When the outcome is unknown it is not sent again: a lost
 * mail is better than a second one.
 *
 * Logs contain row IDs, kinds and SMTP codes, never addresses, names or text.
 */
import type { Clock } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { MailSender } from './types.ts';

/** Waits after the 1st, 2nd, … attempt (s); attempts = length + 1. About a day and a half in all. */
export const RETRY_DELAYS_S: readonly number[] = [60, 5 * 60, 15 * 60, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 12 * 3600];

export interface OutboxMail {
  id: string;
  kind: string;
  /** This attempt, from 1. */
  attempts: number;
  email: string;
}

export interface Outbox<M extends OutboxMail> {
  /** Queues what is due by date (something ran out or will soon). */
  queueDue(): Promise<void>;
  /** Takes the next mail to send and marks it as being sent; null: none. Only a caller that got one may send it, once. */
  claim(): Promise<M | null>;
  finish(id: string, state: 'sent' | 'failed' | 'unknown'): Promise<void>;
  /** Back to the queue: the mail server certainly did not take it. */
  requeue(id: string, afterS: number): Promise<void>;
}

export interface MailMetrics {
  sent: number;
  retried: number;
  failed: number;
  unknown: number;
  lastRunAt: string | null;
}

export interface MailerDeps {
  sender: MailSender;
  clock: Clock;
  log: Logger;
  officeUrl: string | null;
}

export class OutboxMailer<M extends OutboxMail> {
  readonly #outbox: Outbox<M>;
  readonly #text: (mail: M, officeUrl: string | null) => { subject: string; text: string };
  /** For the log, e.g. "support access mail". */
  readonly #label: string;
  readonly #deps: MailerDeps;
  readonly metrics: MailMetrics = { sent: 0, retried: 0, failed: 0, unknown: 0, lastRunAt: null };
  #running: Promise<void> | null = null;
  #stopping = false;

  constructor(label: string, outbox: Outbox<M>, text: (mail: M, officeUrl: string | null) => { subject: string; text: string }, deps: MailerDeps) {
    this.#label = label;
    this.#outbox = outbox;
    this.#text = text;
    this.#deps = deps;
  }

  /** Sends what is due. A run in progress is joined, not started twice. */
  run(): Promise<void> {
    if (this.#stopping) return Promise.resolve();
    this.#running ??= this.#run().finally(() => { this.#running = null; });
    return this.#running;
  }

  /** Shutdown: claims no more mails; resolves when the current send is done. */
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#running?.catch(() => undefined);
  }

  async #run(): Promise<void> {
    await this.#outbox.queueDue();
    while (!this.#stopping) {
      const mail = await this.#outbox.claim();
      if (mail === null) break;
      // A mail server that is down, stalls or refuses the login: the others wait for the next run.
      if (await this.#deliver(mail) === 'wait') break;
    }
    this.metrics.lastRunAt = this.#deps.clock.now().toISOString();
  }

  async #deliver(mail: M): Promise<'done' | 'wait'> {
    const { sender, log, officeUrl } = this.#deps;
    const fields = { mailId: mail.id, kind: mail.kind, attempt: mail.attempts };
    let result;
    try {
      result = await sender.send({ to: mail.email, ...this.#text(mail, officeUrl) });
    } catch {
      // Not expected of a MailSender or the text. Its message could hold an address.
      result = { outcome: 'unknown', code: 'EXCEPTION' } as const;
    }
    try {
      if (result.outcome === 'sent') {
        await this.#outbox.finish(mail.id, 'sent');
        this.metrics.sent++;
        log.info(`${this.#label} sent`, fields);
        return 'done';
      }
      const wait = RETRY_DELAYS_S[mail.attempts - 1];
      if (result.outcome === 'retry' && wait !== undefined) {
        await this.#outbox.requeue(mail.id, wait);
        this.metrics.retried++;
        log.warn(`${this.#label} not sent, tried again later`, { ...fields, code: result.code, retryInS: wait });
        return 'wait';
      }
      const state = result.outcome === 'unknown' ? 'unknown' : 'failed';
      await this.#outbox.finish(mail.id, state);
      this.metrics[state]++;
      log.error(state === 'unknown' ? `${this.#label}: outcome unknown, not sent again` : `${this.#label} not sent, given up`, { ...fields, code: result.code });
      return result.outcome === 'failed' ? 'done' : 'wait';
    } catch (err) {
      // Stays in "sending" in the database: never sent again.
      log.warn(`storing the result of a ${this.#label} failed`, { ...fields, outcome: result.outcome, error: errorMessage(err) });
      return 'wait';
    }
  }
}
