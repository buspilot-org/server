// send-auth-email: Supabase Auth's Send Email hook (server#13). With the hook
// switched on, Auth calls this function instead of its own SMTP mailer for
// every auth email, and the function sends the mail with an HTML and a
// plain-text part (Auth's mailer sends HTML only, which spam filters dislike).
//
// Auth signs each call (Standard Webhooks: webhook-id, webhook-timestamp,
// webhook-signature, HMAC-SHA256 over "id.timestamp.body") with the hook
// secret; calls without a valid signature, or older or newer than 5 minutes,
// are refused. Auth waits about 5 seconds for the answer, then gives up.
//
// Buspilot sends two kinds of auth email:
//   magiclink, signup  the 6-digit sign-in code (templates/magic_link.*);
//                      "signup" is what Auth sends instead when the account
//                      is not confirmed yet
//   invite             the invitation from invite-staff (templates/invite.*)
// Nothing is sent to a made-up address at .invalid (server#393).
// Other kinds (password recovery, email change, reauthentication) are not
// used by Buspilot: they are refused with a message, and nothing is sent.
//
// The invitation names Buspilot Office's address from OFFICE_URL (Auth's
// mailer uses the site URL there); without it, invitations are refused.
// A send is cut off after SEND_DEADLINE_MS, so the answer comes before Auth
// gives up; a mail cut off that way may still arrive.
//
// Answers: 200 {} when sent; otherwise { error: { http_code, message } },
// which Auth passes on to whoever asked for the email.
import { isMadeUpAddress } from "../_shared/address.ts";
import { render, type TemplateData } from "./render.ts";
import { TEMPLATES } from "./templates.gen.ts";
import { type Mail, smtpErrorDetails } from "../_shared/smtp.ts";

export const MAX_AGE_SECONDS = 5 * 60;
/** Auth waits about 5 seconds for the whole call; answer before that. */
export const SEND_DEADLINE_MS = 3500;

export interface Deps {
  /** The hook secret, as Supabase shows it ("v1,whsec_<base64>"); undefined when not set. */
  secret: string | undefined;
  /** Sends the mail within deadlineMs; undefined when SMTP is not set up. */
  send: ((mail: Mail, deadlineMs: number) => Promise<void>) | undefined;
  /**
   * Buspilot Office's address for the invitation (OFFICE_URL). Not the hook's
   * email_data.site_url: that is Auth's own URL, not the site URL.
   */
  officeUrl: string | undefined;
  now(): number;
  log(message: string, details?: Record<string, unknown>): void;
}

interface HookPayload {
  user?: { email?: unknown; user_metadata?: unknown };
  email_data?: { token?: unknown; email_action_type?: unknown; site_url?: unknown };
}

function hookError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { http_code: status, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Checks a Standard Webhooks signature. secret: "v1,whsec_<base64>" or "whsec_<base64>". */
export async function verifySignature(
  secret: string,
  headers: Headers,
  body: string,
  nowMs: number,
): Promise<boolean> {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  const keyBytes = base64ToBytes(secret.replace(/^v1,/, "").replace(/^whsec_/, ""));
  if (!keyBytes || keyBytes.length === 0) return false;
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  for (const part of signatures.split(" ")) {
    const [version, value] = part.split(",", 2);
    if (version !== "v1" || !value) continue;
    const sig = base64ToBytes(value);
    // crypto.subtle.verify compares in constant time.
    if (sig && await crypto.subtle.verify("HMAC", key, sig, signed)) return true;
  }
  return false;
}

const KINDS: Record<string, keyof typeof TEMPLATES> = {
  magiclink: "magic_link",
  signup: "magic_link",
  invite: "invite",
};

export async function handleSendEmail(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== "POST") return hookError(405, "method not allowed");
  if (!deps.secret || !deps.send) {
    deps.log("send-auth-email is not set up", { secret: !!deps.secret, smtp: !!deps.send });
    return hookError(500, "Email sending is not set up. Please try again later.");
  }
  const body = await req.text();
  if (!await verifySignature(deps.secret, req.headers, body, deps.now())) {
    deps.log("send-auth-email refused a call without a valid signature");
    return hookError(401, "invalid signature");
  }

  let payload: HookPayload;
  try {
    payload = JSON.parse(body);
  } catch {
    return hookError(400, "invalid payload");
  }
  const kind = payload.email_data?.email_action_type;
  const email = payload.user?.email;
  if (typeof kind !== "string" || typeof email !== "string" || !email) return hookError(400, "invalid payload");
  const name = KINDS[kind];
  if (!name) {
    deps.log("send-auth-email refused an email type Buspilot does not use", { kind });
    return hookError(400, "This kind of email is not used by Buspilot.");
  }
  if (isMadeUpAddress(email)) {
    deps.log("send-auth-email refused a made-up address", { kind });
    return hookError(400, "This address cannot receive email.");
  }
  const token = payload.email_data?.token;
  if (name === "magic_link" && (typeof token !== "string" || !token)) return hookError(400, "invalid payload");

  if (name === "invite" && !deps.officeUrl) {
    deps.log("send-auth-email needs OFFICE_URL for the invitation");
    return hookError(500, "Email sending is not set up. Please try again later.");
  }

  const metadata = payload.user?.user_metadata;
  const data: TemplateData = {
    Token: typeof token === "string" ? token : "",
    Email: email,
    SiteURL: deps.officeUrl ?? "",
    Data: metadata && typeof metadata === "object" ? metadata as Record<string, unknown> : {},
  };
  const template = TEMPLATES[name];
  let mail: Mail;
  try {
    mail = {
      to: email,
      subject: template.subject,
      html: render(template.html, data, true),
      text: render(template.text, data, false),
    };
  } catch (err) {
    deps.log("send-auth-email could not render a template", { kind, error: (err as Error)?.message ?? null });
    return hookError(500, "The email could not be sent. Please try again in a few minutes.");
  }
  try {
    await deps.send(mail, SEND_DEADLINE_MS);
  } catch (err) {
    // SMTP errors quote the server's reply, which can contain the address:
    // log only the codes.
    deps.log("send-auth-email could not send", { kind, ...smtpErrorDetails(err) });
    return hookError(500, "The email could not be sent. Please try again in a few minutes.");
  }
  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
}
