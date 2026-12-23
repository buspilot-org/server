/**
 * One email over SMTP, with the same settings as the Edge Functions
 * (supabase/functions/_shared/smtp.ts). Port 465: TLS from the start; any
 * other port: STARTTLS, required.
 *
 * It drives nodemailer's connection itself instead of its transport, to know
 * whether a failure came before the text of the mail was handed over. A mail
 * must never go out twice, so only a send the server certainly did not take
 * is retried: one that failed before the server asked for the text (up to
 * and including its answer to DATA), or that it refused with a 4xx or 5xx
 * answer. When the connection breaks or times out after that, the outcome is
 * unknown.
 */
import { Readable } from 'node:stream';
import MailComposer from 'nodemailer/lib/mail-composer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { MailMessage, MailResult, MailSender } from './types.ts';

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  /** The sender, e.g. `Buspilot <noreply@example.org>`. */
  from: string;
}

export interface SmtpTimeouts {
  /** Name lookup, connecting, the greeting and STARTTLS together (ms). */
  connectMs: number;
  /** No answer from the server for this long (ms). */
  idleMs: number;
  /** The whole send (ms); below the shutdown limit in main.ts. */
  totalMs: number;
}

export const defaultSmtpTimeouts: SmtpTimeouts = { connectMs: 5000, idleMs: 5000, totalMs: 8000 };

/** Codes only: the message and the server's answer can hold the address. */
function errorCode(err: unknown): { code: string; response: number | null; command: string } {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; command?: unknown };
  const response = typeof e.responseCode === 'number' && e.responseCode >= 400 ? e.responseCode : null;
  const command = typeof e.command === 'string' ? e.command : '';
  const code = [typeof e.code === 'string' ? e.code : 'ERROR', response, command].filter((x) => x !== null && x !== '').join(' ');
  return { code, response, command };
}

export class SmtpSender implements MailSender {
  readonly #cfg: SmtpConfig;
  readonly #timeouts: SmtpTimeouts;
  readonly #tls: { ca?: string } | undefined;

  constructor(cfg: SmtpConfig, opts: { timeouts?: Partial<SmtpTimeouts>; tls?: { ca?: string } } = {}) {
    this.#cfg = cfg;
    this.#timeouts = { ...defaultSmtpTimeouts, ...opts.timeouts };
    this.#tls = opts.tls;
  }

  async send(mail: MailMessage): Promise<MailResult> {
    let message: Buffer;
    let envelope: { from: string | false; to: string[] };
    try {
      const node = new MailComposer({ from: this.#cfg.from, to: [mail.to], subject: mail.subject, text: mail.text, headers: { 'Auto-Submitted': 'auto-generated' } }).compile();
      envelope = node.getEnvelope();
      message = await node.build();
    } catch (err) {
      return { outcome: 'failed', code: errorCode(err).code };
    }
    if (envelope.to.length !== 1) return { outcome: 'failed', code: 'INVALID_ADDRESS' };
    return this.#deliver(envelope, message);
  }

  #deliver(envelope: { from: string | false; to: string[] }, message: Buffer): Promise<MailResult> {
    const { host, port, user, password } = this.#cfg;
    const connection = new SMTPConnection({
      host,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      connectionTimeout: this.#timeouts.connectMs,
      greetingTimeout: this.#timeouts.connectMs,
      dnsTimeout: this.#timeouts.connectMs,
      socketTimeout: this.#timeouts.idleMs,
      tls: this.#tls,
    });
    return new Promise((resolve) => {
      let handedOver = false;
      let done = false;
      const settle = (result: MailResult): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        connection.close();
        resolve(result);
      };
      const fail = (err: unknown): void => {
        const { code, response, command } = errorCode(err);
        if (response !== null) {
          // This recipient refused for good won't change; anything else may (login, sender, limits).
          settle({ outcome: response >= 500 && command === 'RCPT TO' ? 'failed' : 'retry', code });
        } else if (command === 'API' && (err as { code?: unknown }).code === 'EENVELOPE') {
          settle({ outcome: 'failed', code }); // refused before anything was sent
        } else {
          settle({ outcome: handedOver ? 'unknown' : 'retry', code });
        }
      };
      const timer = setTimeout(() => { fail({ code: 'DEADLINE' }); }, this.#timeouts.totalMs);
      connection.on('error', fail); // stays: later errors of a closed connection are ignored
      // Later: nodemailer closes the connection before it reports a 421 answer.
      connection.on('end', () => { setImmediate(() => { fail({ code: 'CLOSED' }); }); });
      connection.connect((connectError?: unknown) => {
        if (done) return;
        if (connectError) { fail(connectError); return; }
        connection.login({ user, pass: password }, (loginError?: unknown) => {
          if (done) return;
          if (loginError) { fail(loginError); return; }
          // nodemailer pipes the text once the server has accepted DATA.
          const body = Readable.from([message]);
          const pipe = body.pipe.bind(body);
          body.pipe = (destination, options) => {
            handedOver = true;
            return pipe(destination, options);
          };
          connection.send(envelope, body, (sendError?: unknown) => {
            if (sendError) fail(sendError);
            else settle({ outcome: 'sent' });
          });
        });
      });
    });
  }
}
