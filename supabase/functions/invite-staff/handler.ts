// invite-staff: owners add a person to their operator by email (server#32).
//
// POST { operator_id, email, role, display_name? } with the caller's access
// token. The caller must be an owner of the operator (checked in
// add_staff_by_email). If the email has an account, it gets the staff role
// and, when SMTP is set up, a short notice email (notice.ts, office#156). It
// is sent after the answer (deps.background), so neither its time nor a slow
// SMTP server shows whether the address had an account; a failed send is
// logged without the address, the person stays added. If not, Supabase Auth
// invites it (the "invite" email template, sent through
// the project's SMTP) and the new account gets the role. Staff then sign in
// with an email code as usual; there are no passwords.
//
// Responses (JSON):
//   200 { status: "added" }          added (new or existing account; the
//                                     answer is the same, so it does not show
//                                     whether the address has an account)
//   200 { status: "already_staff" }  already staff of this operator; role unchanged
//   400 { error: "invalid_request", field }   email: also any at .invalid, the
//                                     made-up addresses (server#393; drivers
//                                     without an address: add-driver)
//   401 { error: "not_signed_in" }
//   403 { error: "not_allowed" }     not an owner of the operator
//   405 { error: "method_not_allowed" }
//   429 { error: "rate_limited" }    too many people added (10 per operator,
//                                     15 in the project, per hour) or the Auth
//                                     email limit; try later
//
// Answers to signed-in callers are rounded up to whole MIN_ANSWER_MS steps,
// so the time the invitation email takes does not show whether the address
// had an account. One hint remains: if the project's Auth email limit is used
// up (it is shared with sign-in codes), only new addresses get 429.
//   500 { error: "failed" }
//
// The handler takes its dependencies as arguments so it can be tested without
// a database (handler_test.ts); index.ts wires the real clients.
import { isMadeUpAddress } from "../_shared/address.ts";

export const ROLES = ["owner", "editor", "driver"] as const;
export type Role = typeof ROLES[number];

export interface InviteRequest {
  operatorId: string;
  email: string;
  role: Role;
  displayName: string | null;
}

export type AddResult = "added" | "already_staff" | "no_account";

/** Error from a dependency, with the Postgres or Auth error code if known. */
export class DepError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message);
  }
}

export interface Deps {
  /** The signed-in, non-anonymous user for this access token, or null. */
  getUserId(accessToken: string): Promise<string | null>;
  /** public.add_staff_by_email with the service role (afterInvite: the second call, not counted). */
  addStaff(req: InviteRequest, invitedBy: string, afterInvite: boolean): Promise<AddResult>;
  /** The operator's name as { ja, en } (either may be missing). */
  operatorName(operatorId: string): Promise<{ ja?: string; en?: string }>;
  /**
   * Sends the notice to an existing account (notice.ts); absent when SMTP is
   * not set up, then nobody is told.
   */
  notifyAdded?(email: string, role: Role, operatorName: { ja?: string; en?: string }): Promise<void>;
  /** Keeps work going after the answer (EdgeRuntime.waitUntil); awaited if absent. */
  background?(work: Promise<void>): void;
  /** Sends Supabase's invite email; resolves to the new user's id. */
  invite(email: string, data: Record<string, string>): Promise<string>;
  /**
   * Confirms the new user's email and removes the invite-only keys from its
   * metadata. Staff prove the address with the code email at every sign-in,
   * and the invitation email has no link. An unconfirmed user's first code
   * request goes through Auth's sign-up path, whose token the access token
   * hook refuses, so no code was sent (server#194).
   */
  finishInvite(userId: string): Promise<void>;
  log(message: string, details?: Record<string, unknown>): void;
  /** Waits (tests pass a fake). */
  sleep?(ms: number): Promise<void>;
  /** Milliseconds now (tests pass a fake). */
  now?(): number;
}

/** Answers to signed-in callers take a whole multiple of this. */
export const MIN_ANSWER_MS = 3000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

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

type Parsed = { ok: true; value: InviteRequest } | { ok: false; field: string };

/** Validates the request body. Emails are trimmed and lower-cased. */
export function parseInviteRequest(body: unknown): Parsed {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, field: "body" };
  }
  const b = body as Record<string, unknown>;
  if (typeof b.operator_id !== "string" || !UUID.test(b.operator_id)) {
    return { ok: false, field: "operator_id" };
  }
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email) || email.length > 254 || isMadeUpAddress(email)) {
    return { ok: false, field: "email" };
  }
  if (typeof b.role !== "string" || !(ROLES as readonly string[]).includes(b.role)) {
    return { ok: false, field: "role" };
  }
  let displayName: string | null = null;
  if (b.display_name !== undefined && b.display_name !== null) {
    if (typeof b.display_name !== "string") return { ok: false, field: "display_name" };
    const name = b.display_name.replace(/\s+/g, " ").trim();
    // deno-lint-ignore no-control-regex
    if ([...name].length > 60 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
      return { ok: false, field: "display_name" };
    }
    displayName = name === "" ? null : name;
  }
  return {
    ok: true,
    value: { operatorId: b.operator_id, email, role: b.role as Role, displayName },
  };
}

/**
 * The operator's name for an email: owners can rename their operator, so it
 * is cut to 60 characters on one line; each language falls back to the other.
 */
export function shortName(name: { ja?: string; en?: string }): { ja?: string; en?: string } {
  const short = (v?: string) =>
    v === undefined ? undefined : [...v.replace(/\s+/g, " ").trim()].slice(0, 60).join("") || undefined;
  return { ja: short(name.ja) ?? short(name.en), en: short(name.en) ?? short(name.ja) };
}

function errorResponse(err: unknown, deps: Deps): Response {
  if (err instanceof DepError) {
    if (err.code === "42501") return json(403, { error: "not_allowed" });
    if (err.code === "22023") return json(400, { error: "invalid_request", field: "body" });
    if (err.code === "BP429" || err.status === 429 || err.code === "over_email_send_rate_limit") {
      return json(429, { error: "rate_limited" });
    }
  }
  deps.log("invite-staff failed", {
    message: err instanceof Error ? err.message : String(err),
    code: err instanceof DepError ? err.code : undefined,
  });
  return json(500, { error: "failed" });
}

export async function handleInvite(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const userId = token ? await deps.getUserId(token) : null;
  if (!userId) return json(401, { error: "not_signed_in" });

  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const res = await invite(req, deps, userId);
  const elapsed = now() - started;
  const wait = Math.max(1, Math.ceil(elapsed / MIN_ANSWER_MS)) * MIN_ANSWER_MS - elapsed;
  if (wait > 0) await sleep(wait);
  return res;
}

async function invite(req: Request, deps: Deps, userId: string): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid_request", field: "body" });
  }
  const parsed = parseInviteRequest(body);
  if (!parsed.ok) return json(400, { error: "invalid_request", field: parsed.field });
  const input = parsed.value;

  try {
    let result = await deps.addStaff(input, userId, false);
    if (result === "added" && deps.notifyAdded) {
      // An existing account. Only owners get here, as below.
      const notify = deps.notifyAdded;
      const work = (async () => {
        try {
          await notify(input.email, input.role, shortName(await deps.operatorName(input.operatorId)));
        } catch (err) {
          // SMTP errors quote the server's reply, which can contain the
          // address: log only the codes.
          const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; command?: unknown };
          deps.log("invite-staff could not send the notice to an existing account", {
            code: e.code,
            responseCode: e.responseCode,
            command: e.command,
          });
        }
      })();
      if (deps.background) deps.background(work);
      else await work;
    }
    if (result === "no_account") {
      // Only owners get here: add_staff_by_email checked the role first.
      const { ja, en } = shortName(await deps.operatorName(input.operatorId));
      const data: Record<string, string> = {};
      if (ja) data.invited_to_ja = ja;
      if (en) data.invited_to_en = en;
      try {
        const newId = await deps.invite(input.email, data);
        try {
          await deps.finishInvite(newId);
        } catch (err) {
          deps.log("invite-staff could not confirm the new user or clear invite metadata", {
            userId: newId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } catch (err) {
        // Someone created the account in the meantime: add it below. That
        // rare case gets no email at all.
        if (!(err instanceof DepError && err.code === "email_exists")) throw err;
      }
      result = await deps.addStaff(input, userId, true);
      if (result === "no_account") throw new DepError("account missing after invite");
    }
    return json(200, { status: result });
  } catch (err) {
    return errorResponse(err, deps);
  }
}
