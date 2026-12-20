// Unit tests for the sign-up-account handler and the Turnstile helper (no
// database, no network).
// Run: (cd supabase/functions/sign-up-account && deno test)
import { assertEquals } from "@std/assert";
import { SITEVERIFY_URL, turnstileCheck } from "../_shared/turnstile.ts";
import { DepError, type Deps, handleSignUpAccount, MIN_ANSWER_MS, parseRequest } from "./handler.ts";

interface Calls {
  captcha: Array<{ token: string; ip: string | null }>;
  claims: number;
  created: string[];
  logs: string[];
  slept: number[];
}

function fakeDeps(opts: {
  captcha?: boolean | null;
  claim?: DepError;
  create?: DepError;
} = {}): { deps: Deps; calls: Calls } {
  const calls: Calls = { captcha: [], claims: 0, created: [], logs: [], slept: [] };
  let clock = 0;
  const deps: Deps = {
    captcha: opts.captcha === null ? null : (token, ip) => {
      calls.captcha.push({ token, ip });
      return Promise.resolve(opts.captcha ?? true);
    },
    claim: () => {
      calls.claims++;
      return opts.claim ? Promise.reject(opts.claim) : Promise.resolve();
    },
    createAccount: (email) => {
      calls.created.push(email);
      clock += 300;
      return opts.create ? Promise.reject(opts.create) : Promise.resolve();
    },
    log: (m) => {
      calls.logs.push(m);
    },
    now: () => clock,
    sleep: (ms) => {
      calls.slept.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  };
  return { deps, calls };
}

function post(body: unknown, method = "POST"): Request {
  return new Request("http://localhost/sign-up-account", {
    method,
    headers: { "Content-Type": "application/json" },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

const GOOD = { email: "  New.Person@Example.JP ", captcha_token: "tok" };

Deno.test("parseRequest trims and lower-cases the email", () => {
  assertEquals(parseRequest(GOOD), { ok: true, email: "new.person@example.jp", captchaToken: "tok" });
  assertEquals(parseRequest({ email: "nope" }), { ok: false, field: "email" });
  assertEquals(parseRequest([]), { ok: false, field: "body" });
  assertEquals(parseRequest({ email: "a@b.jp" }), { ok: true, email: "a@b.jp", captchaToken: "" });
});

Deno.test("creates a confirmed account and answers ok", async () => {
  const { deps, calls } = fakeDeps();
  const res = await handleSignUpAccount(post(GOOD), deps, "192.0.2.1");
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "ok" });
  assertEquals(calls.captcha, [{ token: "tok", ip: "192.0.2.1" }]);
  assertEquals(calls.claims, 1);
  assertEquals(calls.created, ["new.person@example.jp"]);
});

Deno.test("an existing address gets the same answer", async () => {
  const { deps, calls } = fakeDeps({ create: new DepError("exists", "email_exists", 422) });
  const res = await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "ok" });
  assertEquals(calls.logs, []);
});

Deno.test("answers take whole steps", async () => {
  const { deps, calls } = fakeDeps();
  await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(calls.slept, [MIN_ANSWER_MS - 300]);
});

Deno.test("a failed Turnstile check stops before anything is counted or created", async () => {
  const { deps, calls } = fakeDeps({ captcha: false });
  const res = await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(res.status, 400);
  assertEquals(await res.json(), { error: "captcha_failed" });
  assertEquals(calls.claims, 0);
  assertEquals(calls.created, []);
});

Deno.test("without a Turnstile secret the check is skipped", async () => {
  const { deps, calls } = fakeDeps({ captcha: null });
  const res = await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(res.status, 200);
  assertEquals(calls.created.length, 1);
});

Deno.test("sign-up off and the daily cap map to 403 and 429", async () => {
  for (const [code, status, error] of [["BP403", 403, "sign_up_closed"], ["BP429", 429, "rate_limited"]] as const) {
    const { deps, calls } = fakeDeps({ claim: new DepError("x", code) });
    const res = await handleSignUpAccount(post(GOOD), deps, null);
    assertEquals(res.status, status);
    assertEquals(await res.json(), { error });
    assertEquals(calls.created, []);
  }
});

Deno.test("other errors are 500 and logged without the address", async () => {
  const { deps, calls } = fakeDeps({ create: new DepError("boom", "unexpected_failure", 500) });
  const res = await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(res.status, 500);
  assertEquals(calls.logs, ["sign-up-account failed"]);
});

Deno.test("bad body and method", async () => {
  const { deps } = fakeDeps();
  assertEquals((await handleSignUpAccount(post({ email: 3 }), deps, null)).status, 400);
  assertEquals((await handleSignUpAccount(post(null, "GET"), deps, null)).status, 405);
  assertEquals((await handleSignUpAccount(post(null, "OPTIONS"), deps, null)).status, 200);
});

Deno.test("turnstileCheck: no secret means no check", () => {
  assertEquals(turnstileCheck(undefined), null);
  assertEquals(turnstileCheck(""), null);
});

Deno.test("turnstileCheck posts secret, token and address and reads success", async () => {
  const seen: Array<{ url: string; form: Record<string, string> }> = [];
  let answer: unknown = { success: true };
  const check = turnstileCheck("s3cret", (url, init) => {
    const form: Record<string, string> = {};
    (init?.body as FormData).forEach((v, k) => form[k] = String(v));
    seen.push({ url, form });
    return Promise.resolve(new Response(JSON.stringify(answer)));
  })!;
  assertEquals(await check("tok", "192.0.2.1"), true);
  assertEquals(seen, [{ url: SITEVERIFY_URL, form: { secret: "s3cret", response: "tok", remoteip: "192.0.2.1" } }]);
  answer = { success: false };
  assertEquals(await check("tok", null), false);
  assertEquals(await check("", null), false);
  assertEquals(seen.length, 2);
});

Deno.test("turnstileCheck fails closed on network errors", async () => {
  const check = turnstileCheck("s", () => Promise.reject(new Error("offline")))!;
  assertEquals(await check("tok", null), false);
  const bad = turnstileCheck("s", () => Promise.resolve(new Response("x", { status: 500 })))!;
  assertEquals(await bad("tok", null), false);
});
