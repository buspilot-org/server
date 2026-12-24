// staff-card: owners and editors make a driver's staff card, or a new start
// code for it (server#391). Cancelling, the list and the log are RPCs.
//
// POST { action: "make_card" | "make_start_code", operator_id, user_id } with
// the caller's access token. The database checks that the caller is an owner
// or editor of the operator (not support) and that the person can have a
// card. When SMTP is set up, the driver gets a short notice by email
// (notice.ts), sent after the answer; a failed send is logged without the
// address, the card stays valid.
//
// Responses (JSON):
//   200 { card: { id, card_number, card_secret, start_code, start_code_expires_at } }
//                                     make_start_code: without card_secret.
//                                     The secret and the code are shown only
//                                     here; the server keeps hashes.
//   400 { error: "invalid_request", field }
//   401 { error: "not_signed_in" }
//   403 { error: "not_allowed" }     not an owner or editor of the operator
//   405 { error: "method_not_allowed" }
//   409 { error: "not_possible" }    make_card: no driver here who has signed
//                                     in themself (or was added without
//                                     an email address, server#393);
//                                     make_start_code: no card
//   429 { error: "rate_limited" }    10 cards and start codes a day per person
//   500 { error: "failed" }
//
// The handler takes its dependencies as arguments so it can be tested without
// a database (handler_test.ts); index.ts wires the real clients.
import { isMadeUpAddress } from "../_shared/address.ts";

export const ACTIONS = ["make_card", "make_start_code"] as const;
export type Action = typeof ACTIONS[number];

export interface CardRequest {
  action: Action;
  operatorId: string;
  userId: string;
}

export interface Card {
  id: string;
  card_number: string;
  card_secret?: string;
  start_code: string;
  start_code_expires_at: string;
}

export interface NoticeData {
  email: string | null;
  by_name: string | null;
  operator_name: { ja?: string; en?: string } | null;
}

/** Error from a dependency, with the Postgres error code if known. */
export class DepError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export interface Deps {
  /** The signed-in, non-anonymous user for this access token, or null. */
  getUserId(accessToken: string): Promise<string | null>;
  /** public.make_staff_card or make_staff_card_start_code with the service role. */
  make(req: CardRequest, by: string): Promise<{ card: Card; notice: NoticeData }>;
  /** Tells the driver (notice.ts); absent when SMTP is not set up. */
  notify?(action: Action, email: string, notice: NoticeData): Promise<void>;
  /** Keeps work going after the answer (EdgeRuntime.waitUntil); awaited if absent. */
  background?(work: Promise<void>): void;
  log(message: string, details?: Record<string, unknown>): void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    // The answer can hold the card's secret: nothing on the way keeps it.
    headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

type Parsed = { ok: true; value: CardRequest } | { ok: false; field: string };

export function parseCardRequest(body: unknown): Parsed {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, field: "body" };
  const b = body as Record<string, unknown>;
  if (typeof b.action !== "string" || !(ACTIONS as readonly string[]).includes(b.action)) {
    return { ok: false, field: "action" };
  }
  if (typeof b.operator_id !== "string" || !UUID.test(b.operator_id)) return { ok: false, field: "operator_id" };
  if (typeof b.user_id !== "string" || !UUID.test(b.user_id)) return { ok: false, field: "user_id" };
  return { ok: true, value: { action: b.action as Action, operatorId: b.operator_id, userId: b.user_id } };
}

/** Accounts without a real address (reserved domain) get no mail. */
export function canMail(email: string | null): email is string {
  return email !== null && email.includes("@") && !isMadeUpAddress(email);
}

export async function handleStaffCard(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  let body: unknown;
  try {
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const by = token ? await deps.getUserId(token) : null;
    if (!by) return json(401, { error: "not_signed_in" });

    try {
      body = await req.json();
    } catch {
      return json(400, { error: "invalid_request", field: "body" });
    }
    const parsed = parseCardRequest(body);
    if (!parsed.ok) return json(400, { error: "invalid_request", field: parsed.field });

    const { card, notice } = await deps.make(parsed.value, by);
    if (deps.notify && canMail(notice.email)) {
      const work = tell(deps, deps.notify, parsed.value.action, notice.email, notice);
      if (deps.background) deps.background(work);
      else await work;
    }
    return json(200, { card });
  } catch (err) {
    if (err instanceof DepError) {
      if (err.code === "42501") return json(403, { error: "not_allowed" });
      if (err.code === "BP409") return json(409, { error: "not_possible" });
      if (err.code === "BP429") return json(429, { error: "rate_limited" });
    }
    deps.log("staff-card failed", {
      message: err instanceof Error ? err.message : String(err),
      code: err instanceof DepError ? err.code : undefined,
    });
    return json(500, { error: "failed" });
  }
}

async function tell(
  deps: Deps,
  notify: NonNullable<Deps["notify"]>,
  action: Action,
  email: string,
  notice: NoticeData,
): Promise<void> {
  try {
    await notify(action, email, notice);
  } catch (err) {
    // SMTP errors quote the server's reply, which can contain the address:
    // log only the codes.
    const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; command?: unknown };
    deps.log("staff-card could not send the notice", {
      code: e.code,
      responseCode: e.responseCode,
      command: e.command,
    });
  }
}
