// sign-up-account: a person without an account gets one, for self-service
// sign-up (server#259).
//
// POST { email, captcha_token } without a session. When sign-up is on and the
// Turnstile token is valid, the address gets an account, already confirmed
// (nothing is sent), unless it has one. Office then asks Supabase Auth for the
// usual sign-in code (shouldCreateUser: false), and the email code proves the
// address. An unconfirmed, otherwise unused account at the address (from an
// earlier code request for an unknown address, server#194) is confirmed, or
// it could never get a code. Reserved domains (.invalid, .test, .example,
// .localhost, example.com/net/org) are refused. Creating the account here, not in Auth's sign-up path, keeps the
// access token hook closed to sign-up tokens (server#195).
//
// Responses (JSON):
//   200 { status: "ok" }               same whether or not the address had an account
//   400 { error: "invalid_request", field }
//   400 { error: "captcha_failed" }
//   503 { error: "captcha_not_configured" }  no Turnstile secret and no SIGNUP_CAPTCHA=off
//   403 { error: "sign_up_closed" }
//   405 { error: "method_not_allowed" }
//   429 { error: "rate_limited" }      over the installation's or the client address's daily cap
//   500 { error: "failed" }
//
// Answers take a whole number of MIN_ANSWER_MS steps, so the response time
// does not show whether the address had an account.

import type { CaptchaCheck } from "../_shared/turnstile.ts";

/** Error from a dependency, with the Postgres or Auth error code if known. */
export class DepError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message);
  }
}

export interface Deps {
  /** Checks the Turnstile token; null when no secret is set (check skipped). */
  captcha: CaptchaCheck;
  /** public.claim_signup_account(client): BP403 off, BP429 over a cap (the installation's or the client's). */
  claim(client: string | null): Promise<void>;
  /** Creates a confirmed account; DepError code email_exists if there is one. */
  createAccount(email: string): Promise<void>;
  /** Confirms the address's account if it is unconfirmed and unused (signup_unconfirmed_account). */
  confirmUnused(email: string): Promise<void>;
  log(message: string, details?: Record<string, unknown>): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export const MIN_ANSWER_MS = 2000;
/** The Turnstile widget's action on Office's sign-up form. */
export const SIGN_UP_ACTION = "sign-up";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** Domains that never receive mail (RFC 2606, RFC 6761). */
const RESERVED = /(\.(invalid|test|example|localhost)|@(.+\.)?example\.(com|net|org))$/;

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

export type Parsed =
  | { ok: true; email: string; captchaToken: string }
  | { ok: false; field: string };

/** Validates the body. The email is trimmed and lower-cased. */
export function parseRequest(body: unknown): Parsed {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, field: "body" };
  const b = body as Record<string, unknown>;
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email) || email.length > 254 || RESERVED.test(email)) return { ok: false, field: "email" };
  const captchaToken = typeof b.captcha_token === "string" ? b.captcha_token : "";
  return { ok: true, email, captchaToken };
}

export async function handleSignUpAccount(req: Request, deps: Deps, remoteIp: string | null): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const res = await signUp(req, deps, remoteIp);
  const elapsed = now() - started;
  const wait = Math.max(1, Math.ceil(elapsed / MIN_ANSWER_MS)) * MIN_ANSWER_MS - elapsed;
  if (wait > 0) await sleep(wait);
  return res;
}

async function signUp(req: Request, deps: Deps, remoteIp: string | null): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid_request", field: "body" });
  }
  const parsed = parseRequest(body);
  if (!parsed.ok) return json(400, { error: "invalid_request", field: parsed.field });

  if (deps.captcha === "missing") {
    deps.log("sign-up-account: TURNSTILE_SECRET_KEY is not set (set SIGNUP_CAPTCHA=off to skip the check on purpose)");
    return json(503, { error: "captcha_not_configured" });
  }
  if (deps.captcha && !(await deps.captcha(parsed.captchaToken, remoteIp, SIGN_UP_ACTION))) {
    return json(400, { error: "captcha_failed" });
  }

  try {
    await deps.claim(remoteIp);
    try {
      await deps.createAccount(parsed.email);
    } catch (err) {
      // The address has an account (staff, an earlier sign-up): the answer
      // is the same. Only an unconfirmed, unused one is confirmed.
      if (!(err instanceof DepError && err.code === "email_exists")) throw err;
      await deps.confirmUnused(parsed.email);
    }
    return json(200, { status: "ok" });
  } catch (err) {
    if (err instanceof DepError) {
      if (err.code === "BP403") return json(403, { error: "sign_up_closed" });
      if (err.code === "BP429") return json(429, { error: "rate_limited" });
    }
    // No email in logs.
    deps.log("sign-up-account failed", {
      message: err instanceof Error ? err.message : String(err),
      code: err instanceof DepError ? err.code : undefined,
    });
    return json(500, { error: "failed" });
  }
}
