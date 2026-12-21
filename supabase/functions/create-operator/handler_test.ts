// Unit tests for the create-operator handler (no database).
// Run: (cd supabase/functions/create-operator && deno test)
import { assertEquals } from "@std/assert";
import { DepError, type Deps, handleCreateOperator, type OperatorRequest, parseRequest } from "./handler.ts";

const USER = "a0000000-0000-4000-8000-000000000001";
const OP = "d0000000-0000-4000-8000-000000000001";

interface Calls {
  captcha: string[];
  create: Array<{ userId: string; req: OperatorRequest }>;
  logs: string[];
}

function fakeDeps(
  opts: { captcha?: boolean | null | "missing"; create?: DepError } = {},
): { deps: Deps; calls: Calls } {
  const calls: Calls = { captcha: [], create: [], logs: [] };
  const deps: Deps = {
    getUserId: (token) => Promise.resolve(token === "good" ? USER : null),
    captcha: opts.captcha === null || opts.captcha === "missing" ? opts.captcha : (token, _ip, action) => {
      calls.captcha.push(`${token}:${action}`);
      return Promise.resolve(opts.captcha !== false);
    },
    create: (userId, req) => {
      calls.create.push({ userId, req });
      return opts.create ? Promise.reject(opts.create) : Promise.resolve({ operator_id: OP, slug: "kitano-bus" });
    },
    log: (m) => {
      calls.logs.push(m);
    },
  };
  return { deps, calls };
}

function post(body: unknown, token: string | null = "good", method = "POST"): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request("http://localhost/create-operator", {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

const GOOD = {
  name: "Kitano Bus",
  languages: ["ja", "en"],
  timezone: "Asia/Tokyo",
  referral_code: " ABC-123 ",
  captcha_token: "tok",
};

Deno.test("parseRequest", () => {
  assertEquals(parseRequest(GOOD), {
    ok: true,
    value: { name: "Kitano Bus", languages: ["ja", "en"], timezone: "Asia/Tokyo", referralCode: "ABC-123" },
    captchaToken: "tok",
  });
  assertEquals(parseRequest({ ...GOOD, referral_code: "" }).ok && "ok", "ok");
  assertEquals(parseRequest({ ...GOOD, name: "  " }), { ok: false, field: "name" });
  assertEquals(parseRequest({ ...GOOD, languages: [] }), { ok: false, field: "languages" });
  assertEquals(parseRequest({ ...GOOD, languages: ["ja", "ja"] }), { ok: false, field: "languages" });
  assertEquals(parseRequest({ ...GOOD, languages: ["de"] }), { ok: false, field: "languages" });
  assertEquals(parseRequest({ ...GOOD, timezone: 9 }), { ok: false, field: "timezone" });
  assertEquals(parseRequest({ ...GOOD, referral_code: "no spaces" }), { ok: false, field: "referral_code" });
  assertEquals(parseRequest("x"), { ok: false, field: "body" });
});

Deno.test("creates the operator for the signed-in user", async () => {
  const { deps, calls } = fakeDeps();
  const res = await handleCreateOperator(post(GOOD), deps, null);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { operator_id: OP, slug: "kitano-bus" });
  assertEquals(calls.captcha, ["tok:create-operator"]);
  assertEquals(calls.create.map((c) => c.userId), [USER]);
});

Deno.test("needs a session", async () => {
  const { deps, calls } = fakeDeps();
  assertEquals((await handleCreateOperator(post(GOOD, null), deps, null)).status, 401);
  assertEquals((await handleCreateOperator(post(GOOD, "bad"), deps, null)).status, 401);
  assertEquals(calls.create, []);
});

Deno.test("a failed Turnstile check creates nothing", async () => {
  const { deps, calls } = fakeDeps({ captcha: false });
  const res = await handleCreateOperator(post(GOOD), deps, null);
  assertEquals(res.status, 400);
  assertEquals(await res.json(), { error: "captcha_failed" });
  assertEquals(calls.create, []);
});

Deno.test("with SIGNUP_CAPTCHA=off the check is skipped", async () => {
  const { deps } = fakeDeps({ captcha: null });
  assertEquals((await handleCreateOperator(post(GOOD), deps, null)).status, 200);
});

Deno.test("without a secret and without the opt-out the function refuses", async () => {
  const { deps, calls } = fakeDeps({ captcha: "missing" });
  const res = await handleCreateOperator(post(GOOD), deps, null);
  assertEquals(res.status, 503);
  assertEquals(await res.json(), { error: "captcha_not_configured" });
  assertEquals(calls.create, []);
});

Deno.test("database errors map to answers", async () => {
  const cases: Array<[DepError, number, unknown]> = [
    [new DepError("off", "BP403"), 403, { error: "sign_up_closed" }],
    [new DepError("has one", "BP409"), 409, { error: "already_has_operator" }],
    [new DepError("cap", "BP429"), 429, { error: "rate_limited" }],
    [new DepError("no", "BP401"), 401, { error: "not_signed_in" }],
    [new DepError("review account", "42501"), 403, { error: "not_allowed" }],
    [new DepError("tz", "22023", "timezone"), 400, { error: "invalid_request", field: "timezone" }],
    [new DepError("odd", "22023", "secret"), 400, { error: "invalid_request", field: "body" }],
  ];
  for (const [err, status, body] of cases) {
    const { deps, calls } = fakeDeps({ create: err });
    const res = await handleCreateOperator(post(GOOD), deps, null);
    assertEquals(res.status, status);
    assertEquals(await res.json(), body);
    assertEquals(calls.logs, []);
  }
  const { deps, calls } = fakeDeps({ create: new DepError("boom", "XX000") });
  assertEquals((await handleCreateOperator(post(GOOD), deps, null)).status, 500);
  assertEquals(calls.logs, ["create-operator failed"]);
});

Deno.test("method", async () => {
  const { deps } = fakeDeps();
  assertEquals((await handleCreateOperator(post(null, "good", "GET"), deps, null)).status, 405);
  assertEquals((await handleCreateOperator(post(null, null, "OPTIONS"), deps, null)).status, 200);
});
