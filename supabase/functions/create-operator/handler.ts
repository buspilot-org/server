// create-operator: a signed-in person without an operator creates one and
// becomes its owner, for self-service sign-up (server#259).
//
// POST { name, languages, timezone, referral_code?, captcha_token } with the
// caller's access token (a confirmed, non-anonymous account; anonymous rider
// devices are refused). Calls create_operator_for_signup() with the service
// role after the Turnstile check.
//
// Responses (JSON):
//   200 { operator_id, slug }
//   400 { error: "invalid_request", field }
//   400 { error: "captcha_failed" }
//   401 { error: "not_signed_in" }
//   403 { error: "not_allowed" }           an account that may not own an operator (app review, bus screen)
//   403 { error: "sign_up_closed" }
//   405 { error: "method_not_allowed" }
//   409 { error: "already_has_operator" }  staff of an operator, or signed up before
//   429 { error: "rate_limited" }          over the installation's daily cap
//   503 { error: "captcha_not_configured" } no Turnstile secret and no SIGNUP_CAPTCHA=off
//   500 { error: "failed" }

import type { CaptchaCheck } from "../_shared/turnstile.ts";

/** The Turnstile widget's action on Office's operator form. */
export const CREATE_OPERATOR_ACTION = "create-operator";

export class DepError extends Error {
  constructor(message: string, readonly code?: string, readonly hint?: string) {
    super(message);
  }
}

export interface OperatorRequest {
  name: string;
  languages: string[];
  timezone: string;
  referralCode: string | null;
}

export interface Created {
  operator_id: string;
  slug: string;
}

export interface Deps {
  /** The signed-in, non-anonymous user with a confirmed email, or null. */
  getUserId(accessToken: string): Promise<string | null>;
  captcha: CaptchaCheck;
  /** public.create_operator_for_signup() with the service role. */
  create(userId: string, req: OperatorRequest): Promise<Created>;
  log(message: string, details?: Record<string, unknown>): void;
}

export const LANGUAGES = ["ja", "en"] as const;
const FIELDS = new Set(["name", "languages", "timezone", "referral_code"]);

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
  | { ok: true; value: OperatorRequest; captchaToken: string }
  | { ok: false; field: string };

/**
 * Checks shape and size; the database checks the rest (known time zone, the
 * exact name rules) and names the field in its hint.
 */
export function parseRequest(body: unknown): Parsed {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, field: "body" };
  const b = body as Record<string, unknown>;
  if (typeof b.name !== "string" || b.name.trim() === "" || [...b.name].length > 200) {
    return { ok: false, field: "name" };
  }
  if (
    !Array.isArray(b.languages) || b.languages.length === 0 || b.languages.length > LANGUAGES.length ||
    !b.languages.every((l) => typeof l === "string" && (LANGUAGES as readonly string[]).includes(l)) ||
    new Set(b.languages).size !== b.languages.length
  ) {
    return { ok: false, field: "languages" };
  }
  if (typeof b.timezone !== "string" || b.timezone === "" || b.timezone.length > 64) {
    return { ok: false, field: "timezone" };
  }
  let referralCode: string | null = null;
  if (b.referral_code !== undefined && b.referral_code !== null) {
    if (typeof b.referral_code !== "string") return { ok: false, field: "referral_code" };
    const code = b.referral_code.trim();
    if (code !== "" && !/^[A-Za-z0-9-]{1,32}$/.test(code)) return { ok: false, field: "referral_code" };
    referralCode = code === "" ? null : code;
  }
  const captchaToken = typeof b.captcha_token === "string" ? b.captcha_token : "";
  return {
    ok: true,
    value: { name: b.name, languages: b.languages as string[], timezone: b.timezone, referralCode },
    captchaToken,
  };
}

export async function handleCreateOperator(req: Request, deps: Deps, remoteIp: string | null): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const userId = token ? await deps.getUserId(token) : null;
  if (!userId) return json(401, { error: "not_signed_in" });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "invalid_request", field: "body" });
  }
  const parsed = parseRequest(body);
  if (!parsed.ok) return json(400, { error: "invalid_request", field: parsed.field });

  if (deps.captcha === "missing") {
    deps.log("create-operator: TURNSTILE_SECRET_KEY is not set (set SIGNUP_CAPTCHA=off to skip the check on purpose)");
    return json(503, { error: "captcha_not_configured" });
  }
  if (deps.captcha && !(await deps.captcha(parsed.captchaToken, remoteIp, CREATE_OPERATOR_ACTION))) {
    return json(400, { error: "captcha_failed" });
  }

  try {
    return json(200, await deps.create(userId, parsed.value));
  } catch (err) {
    if (err instanceof DepError) {
      if (err.code === "BP403") return json(403, { error: "sign_up_closed" });
      if (err.code === "BP409") return json(409, { error: "already_has_operator" });
      if (err.code === "BP429") return json(429, { error: "rate_limited" });
      if (err.code === "BP401") return json(401, { error: "not_signed_in" });
      if (err.code === "42501") return json(403, { error: "not_allowed" });
      if (err.code === "22023") {
        return json(400, { error: "invalid_request", field: FIELDS.has(err.hint ?? "") ? err.hint : "body" });
      }
    }
    deps.log("create-operator failed", {
      message: err instanceof Error ? err.message : String(err),
      code: err instanceof DepError ? err.code : undefined,
    });
    return json(500, { error: "failed" });
  }
}
