// SMTP for the Edge Functions that send email themselves: the notices of
// invite-staff (office#156) and staff-card (server#391), and send-auth-email,
// the Auth hook (server#13). Configured only when SMTP_HOST, SMTP_PORT, SMTP_USER,
// SMTP_PASSWORD and MAIL_FROM are all set (Edge Function secrets, shared by
// the project's functions); otherwise there is no mailer.
// Port 465: TLS from the start; any other port: STARTTLS, required. The Edge
// runtime blocks ports 25 and 587, so use 465 or 2525.
// nodemailer comes from the calling function's deno.json and is loaded only
// when SMTP is set up.

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  /** deadlineMs: give up (and close the connection) after this long in all. */
  send(mail: Mail, deadlineMs?: number): Promise<void>;
}

/** Thrown when a send takes longer than its deadline. */
export class DeadlineError extends Error {
  readonly code = "DEADLINE";
}

export interface Timeouts {
  connection: number;
  greeting: number;
  socket: number;
}

export async function smtpMailer(env: { get(name: string): string | undefined }, timeouts: Timeouts) {
  const host = env.get("SMTP_HOST");
  const port = Number(env.get("SMTP_PORT"));
  const user = env.get("SMTP_USER");
  const pass = env.get("SMTP_PASSWORD");
  const from = env.get("MAIL_FROM");
  if (!host || !Number.isInteger(port) || port <= 0 || !user || !pass || !from) return undefined;
  const nodemailer = (await import("nodemailer")).default;
  const options = {
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user, pass },
    // Each applies to one step (connect, greeting, then each command), so a
    // send can take longer than any of them: use deadlineMs to bound it.
    connectionTimeout: timeouts.connection,
    greetingTimeout: timeouts.greeting,
    socketTimeout: timeouts.socket,
  };
  return {
    async send(mail: Mail, deadlineMs?: number) {
      // One connection per mail, so a send that runs out of time can be
      // closed without touching other requests.
      const transport = nodemailer.createTransport(options);
      const sending = transport.sendMail({
        from,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
      if (deadlineMs === undefined) {
        try {
          await sending;
        } finally {
          transport.close();
        }
        return;
      }
      let timer: number | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DeadlineError("send took too long")), deadlineMs);
      });
      try {
        await Promise.race([sending, deadline]);
      } finally {
        clearTimeout(timer);
        transport.close();
        sending.catch(() => {}); // a send cut off by the deadline fails later; nobody waits for it
      }
    },
  } satisfies Mailer;
}

/** Error details that are safe to log: codes, never addresses or content. */
export function smtpErrorDetails(err: unknown): Record<string, unknown> {
  const e = err as { code?: unknown; responseCode?: unknown; command?: unknown };
  return { code: e?.code ?? null, responseCode: e?.responseCode ?? null, command: e?.command ?? null };
}
