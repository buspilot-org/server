// register-shared-phone: a phone for several drivers registers with the
// one-time code Office issued (server#390, public.issue_shared_phone_code).
//
// POST { code } without a session. The code is taken once
// (register_shared_phone). The answer holds the phone's own secret, which is
// shown only here; the server keeps its hash. The secret opens nothing by
// itself: a staff card sign-in will ask for it next to the card and the PIN.
//
// Responses (JSON):
//   200 { phone_id, phone_secret, name, operator_id }
//   400 { error: "invalid_request" }
//   400 { error: "invalid_code" }   unknown, used or expired (one answer for all)
//   405 { error: "method_not_allowed" }
//   500 { error: "failed" }
//
// If an answer gets lost, the code may be used up: Office removes the phone
// and issues a new code.
//
// Answers take at least MIN_ANSWER_MS, so a wrong code is not told apart from
// a right one by time. Codes have 60 random bits and live 30 minutes.
//
// The handler takes its dependencies as arguments so it can be tested without
// a database (handler_test.ts); index.ts wires the real client.

export interface Registered {
  phone_id: string;
  phone_secret: string;
  name: string;
  operator_id: string;
}

/** Error from the database, with the Postgres error code if known. */
export class DepError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export interface Deps {
  /** public.register_shared_phone with the service role; null: no such code. */
  register(code: string): Promise<Registered | null>;
  log(message: string, details?: Record<string, unknown>): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export const MIN_ANSWER_MS = 1000;

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    // The answer can hold the phone's secret: nothing on the way keeps it.
    headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** The code as Office issues it (XXXX-XXXX-XXXX), spaces and dashes allowed. */
export function parseCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const code = (body as Record<string, unknown>).code;
  if (typeof code !== "string" || code.length > 40) return null;
  const plain = code.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z0-9]{12}$/.test(plain) ? plain : null;
}

export async function handleRegister(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const res = await register(req, deps);
  const wait = MIN_ANSWER_MS - (now() - started);
  if (wait > 0) await sleep(wait);
  return res;
}

async function register(req: Request, deps: Deps): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid_request" });
  }
  const code = parseCode(body);
  if (!code) return json(400, { error: "invalid_request" });

  try {
    const phone = await deps.register(code);
    if (!phone) return json(400, { error: "invalid_code" });
    return json(200, {
      phone_id: phone.phone_id,
      phone_secret: phone.phone_secret,
      name: phone.name,
      operator_id: phone.operator_id,
    });
  } catch (err) {
    deps.log("register-shared-phone failed", {
      message: err instanceof Error ? err.message : String(err),
      code: err instanceof DepError ? err.code : undefined,
    });
    return json(500, { error: "failed" });
  }
}
