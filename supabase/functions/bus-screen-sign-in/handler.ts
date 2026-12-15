// bus-screen-sign-in: a bus's screen signs in as the bus with the one-time
// code Office issued (server#269, public.issue_bus_screen_code).
//
// POST { code } without a session. The code is taken once
// (claim_bus_screen_code). A new Auth user is made for the screen (no
// password, a made-up address that receives nothing), attached to the bus
// (attach_bus_screen: a bus account that is a driver of only this bus, with
// a fixed tracking device ID; the bus's previous screen account is deleted),
// and signed in with a one-time sign-in link that is used here and never
// sent.
//
// Responses (JSON):
//   200 { session: { access_token, refresh_token, expires_at }, device_id,
//         vehicle: { id, name }, operator: { id, name } }
//   400 { error: "invalid_request" }
//   400 { error: "invalid_code" }   unknown, used or expired (one answer for all)
//   405 { error: "method_not_allowed" }
//   500 { error: "failed" }          the code is used up: Office issues a new one
//
// Answers take at least MIN_ANSWER_MS, so a wrong code is not told apart from
// a right one by time. Codes have 60 random bits and live 30 minutes.
//
// The handler takes its dependencies as arguments so it can be tested without
// a database (handler_test.ts); index.ts wires the real clients.

export interface Claim {
  operatorId: string;
  vehicleId: string;
  createdBy: string | null;
}

export interface Attached {
  device_id: string;
  vehicle: { id: string; name: unknown };
  operator: { id: string; name: unknown };
}

export interface Session {
  access_token: string;
  refresh_token: string;
  expires_at: number | null;
}

/** Error from a dependency, with the Postgres or Auth error code if known. */
export class DepError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message);
  }
}

export interface Deps {
  /** public.claim_bus_screen_code with the service role; null: no such code. */
  claim(code: string): Promise<Claim | null>;
  /** Makes the screen's Auth user (confirmed, no password); its id. */
  createUser(email: string): Promise<string>;
  /** public.attach_bus_screen with the service role. */
  attach(userId: string, claim: Claim): Promise<Attached>;
  /** A session for the user, through a sign-in link that is never sent. */
  signIn(email: string): Promise<Session>;
  /** Deletes a user made for a screen that could not be attached. */
  deleteUser(userId: string): Promise<void>;
  /** A random id for the screen's address. */
  randomId(): string;
  log(message: string, details?: Record<string, unknown>): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export const MIN_ANSWER_MS = 1000;

/** The made-up address of a screen's account: `.invalid` receives nothing. */
export const SCREEN_EMAIL_DOMAIN = "bus-screen.buspilot.invalid";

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

/** The code as Office shows it (XXXX-XXXX-XXXX), spaces and dashes allowed. */
export function parseCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const code = (body as Record<string, unknown>).code;
  if (typeof code !== "string" || code.length > 40) return null;
  const plain = code.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z0-9]{12}$/.test(plain) ? plain : null;
}

export async function handleSignIn(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const res = await signIn(req, deps);
  const wait = MIN_ANSWER_MS - (now() - started);
  if (wait > 0) await sleep(wait);
  return res;
}

async function signIn(req: Request, deps: Deps): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid_request" });
  }
  const code = parseCode(body);
  if (!code) return json(400, { error: "invalid_request" });

  let claim: Claim | null;
  try {
    claim = await deps.claim(code);
  } catch (err) {
    return failed(err, deps, "claim");
  }
  if (!claim) return json(400, { error: "invalid_code" });

  const email = `bus-${deps.randomId()}@${SCREEN_EMAIL_DOMAIN}`;
  let userId: string;
  try {
    userId = await deps.createUser(email);
  } catch (err) {
    return failed(err, deps, "create user");
  }
  let attached: Attached;
  try {
    attached = await deps.attach(userId, claim);
  } catch (err) {
    try {
      await deps.deleteUser(userId);
    } catch (e) {
      deps.log("bus-screen-sign-in could not delete an unattached user", {
        userId,
        message: e instanceof Error ? e.message : String(e),
      });
    }
    return failed(err, deps, "attach");
  }
  try {
    const session = await deps.signIn(email);
    return json(200, {
      session: {
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_at: session.expires_at,
      },
      device_id: attached.device_id,
      vehicle: attached.vehicle,
      operator: attached.operator,
    });
  } catch (err) {
    // The screen is attached but got no session: Office issues a new code
    // (which replaces this account).
    return failed(err, deps, "sign in");
  }
}

function failed(err: unknown, deps: Deps, step: string): Response {
  deps.log("bus-screen-sign-in failed", {
    step,
    message: err instanceof Error ? err.message : String(err),
    code: err instanceof DepError ? err.code : undefined,
  });
  return json(500, { error: "failed" });
}
