// Unit tests for the sign-up-account handler and the Turnstile helper (no
// database, no network).
// Run: (cd supabase/functions/sign-up-account && deno test)
import { assertEquals } from "@std/assert";
import { clientIp, parseHostnames, SITEVERIFY_URL, turnstileCheck } from "../_shared/turnstile.ts";
import { DepError, type Deps, handleSignUpAccount, MIN_ANSWER_MS, parseRequest, SIGN_UP_ACTION } from "./handler.ts";

interface Calls {
  captcha: Array<{ token: string; ip: string | null; action: string }>;
  claims: number;
  clients: Array<string | null>;
  created: string[];
  confirmed: string[];
  logs: string[];
  slept: number[];
}

function fakeDeps(opts: {
  captcha?: boolean | null | "missing";
  claim?: DepError;
  create?: DepError;
} = {}): { deps: Deps; calls: Calls } {
  const calls: Calls = { captcha: [], claims: 0, clients: [], created: [], confirmed: [], logs: [], slept: [] };
  let clock = 0;
  const deps: Deps = {
    captcha: opts.captcha === null || opts.captcha === "missing" ? opts.captcha : (token, ip, action) => {
      calls.captcha.push({ token, ip, action });
      return Promise.resolve(opts.captcha !== false);
    },
    claim: (client) => {
      calls.claims++;
      calls.clients.push(client);
      return opts.claim ? Promise.reject(opts.claim) : Promise.resolve();
    },
    createAccount: (email) => {
      calls.created.push(email);
      clock += 300;
      return opts.create ? Promise.reject(opts.create) : Promise.resolve();
    },
    confirmUnused: (email) => {
      calls.confirmed.push(email);
      return Promise.resolve();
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
  assertEquals(calls.captcha, [{ token: "tok", ip: "192.0.2.1", action: SIGN_UP_ACTION }]);
  assertEquals(calls.claims, 1);
  assertEquals(calls.clients, ["192.0.2.1"], "the cap counts the client address");
  assertEquals(calls.created, ["new.person@example.jp"]);
});

Deno.test("an existing address gets the same answer", async () => {
  const { deps, calls } = fakeDeps({ create: new DepError("exists", "email_exists", 422) });
  const res = await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "ok" });
  assertEquals(calls.confirmed, ["new.person@example.jp"]);
  assertEquals(calls.logs, []);
});

Deno.test("a new address is not looked up for confirming", async () => {
  const { deps, calls } = fakeDeps();
  await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(calls.confirmed, []);
});

Deno.test("reserved domains are refused", () => {
  for (
    const email of ["a@bus-screen.buspilot.invalid", "a@x.test", "a@example.com", "a@mail.example.org", "a@b.localhost"]
  ) {
    assertEquals(parseRequest({ email }), { ok: false, field: "email" }, email);
  }
  assertEquals(parseRequest({ email: "a@notexample.com" }).ok, true);
});

Deno.test("without a secret and without the opt-out the function refuses", async () => {
  const { deps, calls } = fakeDeps({ captcha: "missing" });
  const res = await handleSignUpAccount(post(GOOD), deps, null);
  assertEquals(res.status, 503);
  assertEquals(await res.json(), { error: "captcha_not_configured" });
  assertEquals(calls.claims, 0);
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

Deno.test("with SIGNUP_CAPTCHA=off the check is skipped", async () => {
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

Deno.test("turnstileCheck without a secret: missing, or skipped with the opt-out", () => {
  assertEquals(turnstileCheck(undefined), "missing");
  assertEquals(turnstileCheck(""), "missing");
  assertEquals(turnstileCheck(undefined, true), null);
});

Deno.test("turnstileCheck posts secret, token and address and reads success and action", async () => {
  const seen: Array<{ url: string; form: Record<string, string> }> = [];
  let answer: unknown = { success: true, action: "sign-up", hostname: "office.example.org" };
  const check = turnstileCheck("s3cret", false, {
    fetchFn: (url, init) => {
      const form: Record<string, string> = {};
      (init?.body as FormData).forEach((v, k) => form[k] = String(v));
      seen.push({ url, form });
      return Promise.resolve(new Response(JSON.stringify(answer)));
    },
  });
  if (typeof check !== "function") throw new Error("expected a check");
  assertEquals(await check("tok", "192.0.2.1", "sign-up"), true);
  assertEquals(seen, [{ url: SITEVERIFY_URL, form: { secret: "s3cret", response: "tok", remoteip: "192.0.2.1" } }]);
  assertEquals(await check("tok", null, "create-operator"), false, "another widget's action");
  answer = { success: true };
  assertEquals(await check("tok", null, "sign-up"), false, "no action");
  answer = { success: false, action: "sign-up" };
  assertEquals(await check("tok", null, "sign-up"), false);
  assertEquals(await check("", null, "sign-up"), false);
  assertEquals(seen.length, 4);
});

Deno.test("turnstileCheck with TURNSTILE_HOSTNAMES: only tokens solved there", async () => {
  let hostname: unknown = "Office.Example.org";
  const check = turnstileCheck("s", false, {
    hostnames: parseHostnames(" office.example.org, ,staging.example.org "),
    fetchFn: () => Promise.resolve(new Response(JSON.stringify({ success: true, action: "sign-up", hostname }))),
  });
  if (typeof check !== "function") throw new Error("expected a check");
  assertEquals(await check("tok", null, "sign-up"), true);
  hostname = "evil.example.net";
  assertEquals(await check("tok", null, "sign-up"), false);
  hostname = undefined;
  assertEquals(await check("tok", null, "sign-up"), false);
});

Deno.test("turnstileCheck fails closed on network errors", async () => {
  const check = turnstileCheck("s", false, { fetchFn: () => Promise.reject(new Error("offline")) });
  if (typeof check !== "function") throw new Error("expected a check");
  assertEquals(await check("tok", null, "sign-up"), false);
  const bad = turnstileCheck("s", false, { fetchFn: () => Promise.resolve(new Response("x", { status: 500 })) });
  if (typeof bad !== "function") throw new Error("expected a check");
  assertEquals(await bad("tok", null, "sign-up"), false);
});

Deno.test("clientIp: only from the configured header, its last entry, only addresses", () => {
  const req = (headers: Record<string, string>) => new Request("http://x/", { headers });
  const xff = req({ "x-forwarded-for": "198.51.100.7, 203.0.113.9" });
  assertEquals(clientIp(xff, undefined), null, "no header configured: unknown");
  assertEquals(clientIp(xff, ""), null);
  assertEquals(clientIp(xff, "x-forwarded-for"), "203.0.113.9", "the entry the nearest proxy added");
  assertEquals(clientIp(req({ "cf-connecting-ip": "2001:DB8::1" }), "cf-connecting-ip"), "2001:db8::1");
  assertEquals(clientIp(req({ "cf-connecting-ip": "not an address" }), "cf-connecting-ip"), null);
  assertEquals(clientIp(req({ "cf-connecting-ip": "999.1.1.1" }), "cf-connecting-ip"), null);
  assertEquals(clientIp(req({}), "cf-connecting-ip"), null);
  for (const bad of ["203.0.113.9:51234", "1.2.3.4:", ":::::", "2001:db8::1::2", "[2001:db8::1]:443", "::g"]) {
    assertEquals(clientIp(req({ "x-real-ip": bad }), "x-real-ip"), null, bad);
  }
  assertEquals(clientIp(req({ "x-real-ip": "2001:0db8:0000::0001" }), "x-real-ip"), "2001:db8::1", "canonical form");
});
