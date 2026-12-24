// card-sign-in: a driver signs in on a shared phone with a printed staff card
// and a PIN (server#392; phones: server#390, cards: server#391).
//
// POST without a session (a session's token only when changing the PIN, to
// keep that session). Every request has phone_secret (from
// register-shared-phone) and card_secret (from the card's QR code), plus:
//   nothing                 what to ask the driver for
//   pin                     sign in
//   start_code, new_pin     first use, or after a new start code: set the PIN
//                           and sign in
//   pin, new_pin            change the PIN; ends the card's other sessions
//
// Changing the PIN: phone, card and PIN allow it, the token only names the
// session to keep (server#444). Without a token, or with one that Auth clearly
// refuses (not valid, expired, signed out), all of the card's sessions end.
// When Auth gives no clear answer, the request is refused as busy first.
//
// The database checks everything and counts wrong tries (card_sign_in). Then
// the session is opened with a sign-in link that is used here and never sent,
// recorded as a card session after a second check (record_card_session), and
// refreshed once, so that the tokens returned have passed the access token
// hook as those of a card session: 15 minutes each, 16 hours in all.
//
// Responses (JSON):
//   200 { next: "pin" | "start_code" }
//   200 { session: { access_token, refresh_token, expires_at } }
//                                       expires_at: the access token's own end
//   200 { changed: true }
//   400 { error: "invalid_request" }
//   403 { error: "phone_not_registered" | "card_not_valid" | "locked" |
//                "wrong_pin" | "wrong_start_code" | "start_code_ended" |
//                "use_email" }          use_email: right PIN, but this account
//                                       can't use a card now; the email code
//                                       works
//   405 { error: "method_not_allowed" }
//   409 { error: "pin_needed" | "start_code_needed" }   sent the other one
//   422 { error: "pin_too_easy" }       nothing was used up or counted
//   429 { error: "waiting", retry_after }   seconds; also as Retry-After
//   500 { error: "failed" }
//   503 { error: "busy" }               try again
//     signing in: the PIN or start code was right, but there is no session.
//       After a start code the new PIN is already set: try again with { pin }
//     changing the PIN: Auth could not check the token. Nothing was changed or
//       counted
//
// The handler takes its dependencies as arguments so it can be tested without
// a database (handler_test.ts); index.ts wires the real clients.

import { isMadeUpAddress } from "../_shared/address.ts";

export interface CardRequest {
  phoneSecret: string;
  cardSecret: string;
  pin?: string;
  startCode?: string;
  newPin?: string;
}

/** What card_sign_in returns; the other fields come with "ok" (Passed) or "waiting". */
export interface Checked {
  status: string;
  retry_after?: number;
}

export interface Passed extends Checked {
  status: "ok";
  card_id: string;
  phone_id: string;
  user_id: string;
  pin_version: string;
  email: string | null;
}

export interface Session {
  access_token: string;
  refresh_token: string;
}

/** Error from a dependency, with the Postgres or Auth error code if known. */
export class DepError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message);
  }
}

export interface Deps {
  /** public.card_sign_in with the service role. */
  check(req: CardRequest, keepSession: string | null): Promise<Checked>;
  /**
   * public.lend_card_only_address: a made-up address for a driver without one
   * (server#393), until record() takes it away again; null if the card may no
   * longer be used or another sign-in of the driver is running.
   */
  lendAddress(checked: Passed): Promise<string | null>;
  /** public.return_card_only_address: after a failure, so that the next try works at once. */
  returnAddress(checked: Passed, address: string): Promise<void>;
  /** A session for this user, through a sign-in link that is never sent. */
  signIn(email: string, userId: string): Promise<Session>;
  /** public.record_card_session: false when the card may no longer be used. */
  record(sessionId: string, checked: Passed): Promise<boolean>;
  refresh(refreshToken: string): Promise<Session>;
  /** public.end_card_session. */
  end(sessionId: string): Promise<void>;
  /** The session an access token names, checked with Auth: see sessionFromCheck. */
  sessionOf(accessToken: string): Promise<string | null>;
  log(message: string, details?: Record<string, unknown>): void;
  now?(): number;
}

/** The hook's 15 minutes, with a minute for clocks that differ. */
export const MAX_TOKEN_S = 16 * 60;

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    // Answers can hold tokens: nothing on the way keeps them.
    headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

export function parseRequest(body: unknown): CardRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const field = (name: string, form: RegExp): string | undefined | null => {
    const v = b[name];
    if (v === undefined || v === null) return undefined;
    return typeof v === "string" && form.test(v) ? v : null;
  };
  const phoneSecret = field("phone_secret", /^[0-9a-f]{64}$/);
  const cardSecret = field("card_secret", /^[A-HJ-NP-Z2-9]{26}$/);
  const pin = field("pin", /^[0-9]{4}$/);
  const startCode = field("start_code", /^[0-9]{6}$/);
  const newPin = field("new_pin", /^[0-9]{4}$/);
  if (!phoneSecret || !cardSecret || pin === null || startCode === null || newPin === null) return null;
  if (pin && startCode) return null;
  if (startCode && !newPin) return null;
  if (newPin && !pin && !startCode) return null;
  return { phoneSecret, cardSecret, pin, startCode, newPin };
}

/** The claims this function needs, from a token that Auth just made or checked. */
export function readToken(token: string): { sessionId: string; userId: string; exp: number } {
  const part = token.split(".")[1] ?? "";
  const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
  if (typeof claims.session_id !== "string" || typeof claims.sub !== "string" || typeof claims.exp !== "number") {
    throw new Error("token without session_id, sub or exp");
  }
  return { sessionId: claims.session_id, userId: claims.sub, exp: claims.exp };
}

/**
 * Whether Auth's error is its verdict on the token itself. Everything else (no
 * connection, a gateway's page, a server error, a rate limit, a wrong key)
 * says nothing about the token.
 */
function tokenRefused(error: { name?: string; code?: string }): boolean {
  // auth-js turns session_not_found into this error, without a code.
  if (error.name === "AuthSessionMissingError") return true;
  return ["bad_jwt", "session_not_found", "session_expired", "user_not_found", "user_banned"].includes(
    error.code ?? "",
  );
}

/** What auth.getUser answers, as far as it is used here. */
export interface UserCheck {
  data: { user: { id?: unknown } | null };
  error: { message: string; name?: string; code?: string; status?: number } | null;
}

/**
 * The id of the session to keep, from Auth's answer about a token; null when
 * Auth refuses the token or the token names no session. Throws when Auth gave
 * no clear answer.
 */
export function sessionFromCheck({ data, error }: UserCheck, token: string): string | null {
  if (error && tokenRefused(error)) return null;
  // supabase-js takes any JSON object for a user, also an empty one.
  if (error || typeof data.user?.id !== "string") {
    throw new DepError(error?.message ?? "no user", error?.code, error?.status);
  }
  try {
    return readToken(token).sessionId;
  } catch {
    return null;
  }
}

const REFUSALS: Record<string, number> = {
  phone_not_registered: 403,
  card_not_valid: 403,
  locked: 403,
  wrong_pin: 403,
  wrong_start_code: 403,
  start_code_ended: 403,
  use_email: 403,
  pin_needed: 409,
  start_code_needed: 409,
  pin_too_easy: 422,
};

export async function handleCardSignIn(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid_request" });
  }
  const parsed = parseRequest(body);
  if (!parsed) return json(400, { error: "invalid_request" });

  let keep: string | null = null;
  if (parsed.pin && parsed.newPin) {
    try {
      keep = await ownSession(req, deps);
    } catch (err) {
      // Going on would end the session of the phone that asks.
      log(err, deps, "own session");
      return json(503, { error: "busy" });
    }
  }

  let checked: Checked;
  try {
    checked = await deps.check(parsed, keep);
  } catch (err) {
    log(err, deps, "check");
    return json(500, { error: "failed" });
  }

  const asked = !parsed.pin && !parsed.startCode;
  if (asked && checked.status === "pin_needed") return json(200, { next: "pin" });
  if (asked && checked.status === "start_code_needed") return json(200, { next: "start_code" });
  if (checked.status === "changed") return json(200, { changed: true });
  if (checked.status === "waiting") {
    const s = checked.retry_after ?? 0;
    return json(429, { error: "waiting", retry_after: s }, { "Retry-After": String(s) });
  }
  if (Object.hasOwn(REFUSALS, checked.status)) return json(REFUSALS[checked.status], { error: checked.status });
  if (checked.status !== "ok") {
    deps.log("card-sign-in: unknown status", { status: checked.status });
    return json(500, { error: "failed" });
  }
  return await openSession(checked as Passed, deps);
}

async function ownSession(req: Request, deps: Deps): Promise<string | null> {
  const auth = req.headers.get("Authorization") ?? "";
  // Clients without a session send the public key here, which is no token.
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return token.split(".").length === 3 ? await deps.sessionOf(token) : null;
}

async function openSession(checked: Passed, deps: Deps): Promise<Response> {
  let sessionId: string | undefined;
  let step = "lend address";
  let lent: string | null = null;
  try {
    let email = checked.email;
    // A made-up one is left over from a sign-in that broke off, or belongs to
    // one that is running.
    if (!email || isMadeUpAddress(email)) email = lent = await deps.lendAddress(checked);
    if (!email) throw new Error("no address, or another sign-in is running");
    step = "sign in";
    const first = await deps.signIn(email, checked.user_id);
    const token = readToken(first.access_token);
    sessionId = token.sessionId;
    if (token.userId !== checked.user_id) throw new Error("session of another account");
    step = "record";
    if (!await deps.record(sessionId, checked)) {
      // Cancelled, removed or changed in this moment; the session is deleted.
      // The next try gets the reason.
      if (lent) await takeBack(checked, lent, deps);
      return json(503, { error: "busy" });
    }
    step = "refresh";
    const session = await deps.refresh(first.refresh_token);
    const { exp, sessionId: refreshed } = readToken(session.access_token);
    // Longer: the access token hook is not on, and nothing would stop its tokens in time.
    if (refreshed !== sessionId || exp > (deps.now ?? Date.now)() / 1000 + MAX_TOKEN_S) {
      throw new Error("the access token hook did not limit the token");
    }
    return json(200, {
      session: { access_token: session.access_token, refresh_token: session.refresh_token, expires_at: exp },
    });
  } catch (err) {
    log(err, deps, step);
    if (sessionId) {
      try {
        await deps.end(sessionId);
      } catch (e) {
        log(e, deps, "end");
      }
    }
    if (lent) await takeBack(checked, lent, deps);
    return json(503, { error: "busy" });
  }
}

async function takeBack(checked: Passed, address: string, deps: Deps): Promise<void> {
  try {
    await deps.returnAddress(checked, address);
  } catch (err) {
    log(err, deps, "return address");
  }
}

function log(err: unknown, deps: Deps, step: string): void {
  deps.log("card-sign-in failed", {
    step,
    message: err instanceof Error ? err.message : String(err),
    code: err instanceof DepError ? err.code : undefined,
    status: err instanceof DepError ? err.status : undefined,
  });
}
