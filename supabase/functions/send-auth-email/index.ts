// Entry point of the send-auth-email Edge Function, Supabase Auth's Send
// Email hook (server#13; see handler.ts). Needs the Edge Function secrets
// SEND_EMAIL_HOOK_SECRET (the secret Supabase shows for the hook,
// "v1,whsec_…"), SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, MAIL_FROM
// (../_shared/smtp.ts) and, for invitations, OFFICE_URL (Buspilot Office's
// address). Without them calls are refused, so switch the hook on only after
// setting them.
import { handleSendEmail } from "./handler.ts";
import { smtpMailer } from "../_shared/smtp.ts";

// Short steps; handler.ts bounds the whole send.
const mailer = await smtpMailer(Deno.env, { connection: 2500, greeting: 2500, socket: 3500 });

Deno.serve((req) =>
  handleSendEmail(req, {
    secret: Deno.env.get("SEND_EMAIL_HOOK_SECRET") || undefined,
    send: mailer ? (mail, deadlineMs) => mailer.send(mail, deadlineMs) : undefined,
    officeUrl: Deno.env.get("OFFICE_URL") || undefined,
    now: () => Date.now(),
    log(message, details) {
      // No addresses, codes or names in logs.
      console.error(message, JSON.stringify(details ?? {}));
    },
  })
);
