/**
 * Emails to an operator's owners when Buspilot support access starts, is
 * renewed and ends (server#198).
 *
 * The database queues them (private.support_mail, migration
 * 20270215100000_support_access_mails.sql); every SUPPORT_MAIL_POLL_SECONDS
 * the engine queues those for grants that ran out and sends what is due, one
 * after another. Each mail is claimed before its send, so several engines and
 * restarts send it once. It is tried again only when the mail server
 * certainly did not take it, with growing waits; the database stops after 3
 * days. When the outcome is unknown it is not sent again: a lost mail is
 * better than a second one.
 *
 * Without SMTP settings nothing runs; support access works the same.
 *
 * Logs contain row IDs, kinds and SMTP codes, never addresses, names or text.
 */
import type { Clock } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { supportMailText } from './support-text.ts';
import type { MailSender, SupportMail, SupportMailStore } from './types.ts';

/** Waits after the 1st, 2nd, … attempt (s); attempts = length + 1. About a day and a half in all. */
export const RETRY_DELAYS_S: readonly number[] = [60, 5 * 60, 15 * 60, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 12 * 3600];

export interface SupportMailMetrics {
  sent: number;
  retried: number;
  failed: number;
  unknown: number;
  lastRunAt: string | null;
}

export class SupportMailer {
  readonly #store: SupportMailStore;
  readonly #sender: MailSender;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #officeUrl: string | null;
  readonly metrics: SupportMailMetrics = { sent: 0, retried: 0, failed: 0, unknown: 0, lastRunAt: null };
  #running: Promise<void> | null = null;
  #stopping = false;

  constructor(opts: { store: SupportMailStore; sender: MailSender; clock: Clock; log: Logger; officeUrl: string | null }) {
    this.#store = opts.store;
    this.#sender = opts.sender;
    this.#clock = opts.clock;
    this.#log = opts.log;
    this.#officeUrl = opts.officeUrl;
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
    await this.#store.queueExpiredSupportMails();
    while (!this.#stopping) {
      const mail = await this.#store.claimSupportMail();
      if (mail === null) break;
      // A mail server that is down, stalls or refuses the login: the others wait for the next run.
      if (await this.#deliver(mail) === 'wait') break;
    }
    this.metrics.lastRunAt = this.#clock.now().toISOString();
  }

  async #deliver(mail: SupportMail): Promise<'done' | 'wait'> {
    const fields = { mailId: mail.id, kind: mail.kind, attempt: mail.attempts };
    let result;
    try {
      result = await this.#sender.send({ to: mail.email, ...supportMailText(mail, this.#officeUrl) });
    } catch {
      // Not expected of a MailSender or the text. Its message could hold an address.
      result = { outcome: 'unknown', code: 'EXCEPTION' } as const;
    }
    try {
      if (result.outcome === 'sent') {
        await this.#store.finishSupportMail(mail.id, 'sent');
        this.metrics.sent++;
        this.#log.info('support access mail sent', fields);
        return 'done';
      }
      const wait = RETRY_DELAYS_S[mail.attempts - 1];
      if (result.outcome === 'retry' && wait !== undefined) {
        await this.#store.requeueSupportMail(mail.id, wait);
        this.metrics.retried++;
        this.#log.warn('support access mail not sent, tried again later', { ...fields, code: result.code, retryInS: wait });
        return 'wait';
      }
      const state = result.outcome === 'unknown' ? 'unknown' : 'failed';
      await this.#store.finishSupportMail(mail.id, state);
      this.metrics[state]++;
      this.#log.error(state === 'unknown' ? 'support access mail: outcome unknown, not sent again' : 'support access mail not sent, given up', { ...fields, code: result.code });
      return result.outcome === 'failed' ? 'done' : 'wait';
    } catch (err) {
      // Stays in "sending" in the database: never sent again.
      this.#log.warn('storing a support access mail result failed', { ...fields, outcome: result.outcome, error: errorMessage(err) });
      return 'wait';
    }
  }
}
