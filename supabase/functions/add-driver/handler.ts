// add-driver: owners add a driver who has no email address, by name only
// (server#393). People with an address are added by invite-staff.
//
// POST { operator_id, display_name } with the caller's access token. The
// caller must be an owner of the operator (checked in the database, before
// and again after the account is made). Supabase Auth can only make accounts
// with an address, so the account gets a made-up one at a domain that
// receives nothing; add_card_only_driver takes it away at once. Nothing is
// sent. The driver signs in only with a staff card (staff-card, card-sign-in).
//
// Responses (JSON):
//   200 { status: "added", user_id }
//   400 { error: "invalid_request", field }
//   401 { error: "not_signed_in" }
//   403 { error: "not_allowed" }     not an owner of the operator
//   405 { error: "method_not_allowed" }
//   429 { error: "rate_limited" }    50 a day per operator
//   500 { error: "failed" }          nobody was added
//
// The handler takes its dependencies as arguments so it can be tested without
// a database (handler_test.ts); index.ts wires the real clients.

export interface AddRequest {
  operatorId: string;
  displayName: string;
}

/** Error from a dependency, with the Postgres or Auth error code if known. */
export class DepError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message);
  }
}

export interface Deps {
  /** The signed-in, non-anonymous user for this access token, or null. */
  getUserId(accessToken: string): Promise<string | null>;
  /** public.may_add_card_only_driver with the service role: raises if not. */
  mayAdd(req: AddRequest, by: string): Promise<void>;
  /** Makes the Auth user (confirmed, nothing sent); its id. */
  createUser(email: string): Promise<string>;
  /** public.add_card_only_driver with the service role. */
  add(userId: string, req: AddRequest, by: string): Promise<void>;
  /** Deletes a user made for a driver who could not be added. */
  deleteUser(userId: string): Promise<void>;
  /** A random id for the made-up address. */
  randomId(): string;
  log(message: string, details?: Record<string, unknown>): void;
}

/** As private.card_only_address() in the database makes them. */
export function madeUpAddress(id: string): string {
  return `driver-${id}@no-email.buspilot.invalid`;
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
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

type Parsed = { ok: true; value: AddRequest } | { ok: false; field: string };

export function parseAddRequest(body: unknown): Parsed {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, field: "body" };
  const b = body as Record<string, unknown>;
  if (typeof b.operator_id !== "string" || !UUID.test(b.operator_id)) return { ok: false, field: "operator_id" };
  if (typeof b.display_name !== "string") return { ok: false, field: "display_name" };
  const name = b.display_name.replace(/\s+/g, " ").trim();
  // deno-lint-ignore no-control-regex
  if (name === "" || [...name].length > 60 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    return { ok: false, field: "display_name" };
  }
  return { ok: true, value: { operatorId: b.operator_id, displayName: name } };
}

export async function handleAddDriver(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  try {
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const by = token ? await deps.getUserId(token) : null;
    if (!by) return json(401, { error: "not_signed_in" });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: "invalid_request", field: "body" });
    }
    const parsed = parseAddRequest(body);
    if (!parsed.ok) return json(400, { error: "invalid_request", field: parsed.field });

    await deps.mayAdd(parsed.value, by);
    const userId = await deps.createUser(madeUpAddress(deps.randomId()));
    try {
      await deps.add(userId, parsed.value, by);
    } catch (err) {
      try {
        await deps.deleteUser(userId);
      } catch (e) {
        deps.log("add-driver could not delete an unused account", {
          userId,
          code: e instanceof DepError ? e.code : undefined,
        });
      }
      throw err;
    }
    return json(200, { status: "added", user_id: userId });
  } catch (err) {
    if (err instanceof DepError) {
      if (err.code === "42501") return json(403, { error: "not_allowed" });
      if (err.code === "BP429") return json(429, { error: "rate_limited" });
    }
    deps.log("add-driver failed", {
      message: err instanceof Error ? err.message : String(err),
      code: err instanceof DepError ? err.code : undefined,
    });
    return json(500, { error: "failed" });
  }
}
