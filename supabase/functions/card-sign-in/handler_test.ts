// Unit tests for the card-sign-in handler (no database).
// Run: deno test supabase/functions/card-sign-in/
import { assert, assertEquals, assertRejects } from "@std/assert";
import { createClient } from "@supabase/supabase-js";
import {
  type CardRequest,
  DepError,
  type Deps,
  handleCardSignIn,
  parseRequest,
  type Passed,
  sessionFromCheck,
} from "./handler.ts";

const PHONE = "ab".repeat(32);
const CARD = "ABCDEFGHJKLMNPQRSTUVWXYZ23";
const NOW = 1_800_000_000;
const base = { phone_secret: PHONE, card_secret: CARD };
const OK: Passed = {
  status: "ok",
  card_id: "c",
  phone_id: "p",
  user_id: "u",
  pin_version: "v",
  email: "d@example.test",
};

const token = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.s`;
const claims = { session_id: "s1", sub: "u" };

type Step = "check" | "lendAddress" | "returnAddress" | "signIn" | "record" | "refresh" | "end" | "sessionOf";

function fakeDeps(
  o: Partial<Record<Step, unknown>> & { exp?: number } = {},
) {
  const calls: string[] = [];
  const logs: string[] = [];
  const signedIn: string[] = [];
  let request: CardRequest | undefined;
  let kept: string | null = null;
  const answer = <T>(name: Step, value: T): Promise<T> => {
    calls.push(name);
    const v = name in o ? o[name] : value;
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v as T);
  };
  const deps: Deps = {
    check: (r, keep) => {
      request = r;
      kept = keep;
      return answer("check", OK);
    },
    lendAddress: () => answer("lendAddress", "driver-1@no-email.buspilot.invalid"),
    returnAddress: () => answer("returnAddress", undefined),
    signIn: (email) => {
      signedIn.push(email);
      return answer("signIn", { access_token: token({ ...claims, exp: NOW + 3600 }), refresh_token: "r1" });
    },
    record: () => answer("record", true),
    refresh: () =>
      answer("refresh", { access_token: token({ ...claims, exp: o.exp ?? NOW + 900 }), refresh_token: "r2" }),
    end: () => answer("end", undefined),
    sessionOf: () => answer("sessionOf", "own"),
    log: (m, d) => logs.push(`${m} ${JSON.stringify(d)}`),
    now: () => NOW * 1000,
  };
  return { deps, calls, logs, signedIn, request: () => request, kept: () => kept };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://x/card-sign-in", { method: "POST", headers, body: JSON.stringify(body) });
}

Deno.test("card and PIN: the refreshed tokens, with the token's own end", async () => {
  const f = fakeDeps();
  const res = await handleCardSignIn(post({ ...base, pin: "4711" }), f.deps);
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Cache-Control"), "no-store");
  const { session } = await res.json();
  assertEquals([session.refresh_token, session.expires_at], ["r2", NOW + 900]);
  assertEquals(f.calls, ["check", "signIn", "record", "refresh"]);
  assertEquals(f.logs, []);
});

Deno.test("a driver without an address gets one for the sign-in only", async () => {
  const check = { ...OK, email: null };
  const f = fakeDeps({ check });
  const res = await handleCardSignIn(post({ ...base, pin: "4711" }), f.deps);
  assertEquals(res.status, 200);
  assertEquals(f.calls, ["check", "lendAddress", "signIn", "record", "refresh"]);
  assertEquals(f.signedIn, ["driver-1@no-email.buspilot.invalid"]);
  assert(!(await res.text()).includes(".invalid"));

  // An address left over from a sign-in that broke off is not used again.
  const left = fakeDeps({ check: { ...OK, email: "driver-0@no-email.buspilot.invalid" } });
  assertEquals((await handleCardSignIn(post({ ...base, pin: "4711" }), left.deps)).status, 200);
  assertEquals(left.signedIn, ["driver-1@no-email.buspilot.invalid"]);

  // Whatever fails, it is taken back.
  for (
    const [o, last] of [
      [{ signIn: new DepError("x", "over_request_rate_limit", 429) }, []],
      [{ record: false }, []],
      [{ refresh: new DepError("x", "y", 500) }, ["end"]],
      [{ record: new DepError("x"), returnAddress: new DepError("y") }, ["end"]],
    ] as const
  ) {
    const g = fakeDeps({ check, ...o });
    assertEquals((await handleCardSignIn(post({ ...base, pin: "4711" }), g.deps)).status, 503);
    assertEquals(g.calls.slice(-1 - last.length), [...last, "returnAddress"]);
    assert(!g.logs.join().includes(".invalid"));
  }

  // None lent (the card was changed in this moment), or a failure: no session.
  for (const lendAddress of [null, new DepError("x", "XX000")]) {
    const g = fakeDeps({ check, lendAddress });
    const no = await handleCardSignIn(post({ ...base, pin: "4711" }), g.deps);
    assertEquals([no.status, await no.json()], [503, { error: "busy" }]);
    assertEquals(g.calls, ["check", "lendAddress"]);
  }
});

Deno.test("what to ask for", async () => {
  for (const [status, next] of [["pin_needed", "pin"], ["start_code_needed", "start_code"]]) {
    const f = fakeDeps({ check: { status } });
    const res = await handleCardSignIn(post(base), f.deps);
    assertEquals([res.status, await res.json()], [200, { next }]);
    // The same status when the other one was sent is a refusal.
    assertEquals((await handleCardSignIn(post({ ...base, pin: "4711" }), f.deps)).status, 409);
    assert(!f.calls.includes("signIn"));
  }
});

Deno.test("refusals open no session", async () => {
  for (
    const [status, code] of [
      ["phone_not_registered", 403],
      ["card_not_valid", 403],
      ["locked", 403],
      ["wrong_pin", 403],
      ["wrong_start_code", 403],
      ["start_code_ended", 403],
      ["use_email", 403],
      ["pin_too_easy", 422],
    ] as const
  ) {
    const f = fakeDeps({ check: { status } });
    const res = await handleCardSignIn(post({ ...base, pin: "4711" }), f.deps);
    assertEquals([res.status, await res.json()], [code, { error: status }]);
    assertEquals(f.calls, ["check"]);
  }
  const f = fakeDeps({ check: { status: "waiting", retry_after: 840 } });
  const res = await handleCardSignIn(post({ ...base, pin: "4711" }), f.deps);
  assertEquals([res.status, res.headers.get("Retry-After")], [429, "840"]);
  for (const check of [{ status: "new" }, { status: "toString" }, new DepError("x", "08006")]) {
    assertEquals((await handleCardSignIn(post({ ...base, pin: "4711" }), fakeDeps({ check }).deps)).status, 500);
  }
});

Deno.test("no token when anything fails after the PIN, and the session ends", async () => {
  const cases: [Parameters<typeof fakeDeps>[0], string[]][] = [
    [{ signIn: new DepError("rate", "over_request_rate_limit", 429) }, ["check", "signIn"]],
    // The database has deleted the session already.
    [{ record: false }, ["check", "signIn", "record"]],
    [{ record: new DepError("x") }, ["check", "signIn", "record", "end"]],
    [{ refresh: new DepError("x") }, ["check", "signIn", "record", "refresh", "end"]],
    // The hook is off: a token of an hour.
    [{ exp: NOW + 3600 }, ["check", "signIn", "record", "refresh", "end"]],
    [{ refresh: new DepError("x"), end: new DepError("y") }, ["check", "signIn", "record", "refresh", "end"]],
    [{ check: { ...OK, user_id: "other" } }, ["check", "signIn", "end"]],
    [{ check: { ...OK, email: null }, lendAddress: null }, ["check", "lendAddress"]],
  ];
  for (const [o, calls] of cases) {
    const f = fakeDeps(o);
    const res = await handleCardSignIn(post({ ...base, pin: "4711" }), f.deps);
    assertEquals([res.status, await res.json()], [503, { error: "busy" }]);
    assertEquals(f.calls, calls);
  }
});

Deno.test("a start code signs in too, and says busy when Auth fails", async () => {
  const body = { ...base, start_code: "123456", new_pin: "4711" };
  const f = fakeDeps();
  assertEquals((await handleCardSignIn(post(body), f.deps)).status, 200);
  assertEquals([f.request()?.startCode, f.request()?.newPin, f.request()?.pin], ["123456", "4711", undefined]);
  const busy = fakeDeps({ signIn: new DepError("x") });
  assertEquals((await handleCardSignIn(post(body), busy.deps)).status, 503);
  // Then the PIN is set: sent again as it was, the request is a 409.
  const again = fakeDeps({ check: { status: "pin_needed" } });
  assertEquals((await handleCardSignIn(post(body), again.deps)).status, 409);
});

Deno.test("changing the PIN keeps the session it is changed from", async () => {
  const f = fakeDeps({ check: { status: "changed" } });
  const body = { ...base, pin: "4711", new_pin: "8261" };
  const res = await handleCardSignIn(post(body, { Authorization: "Bearer a.b.c" }), f.deps);
  assertEquals([res.status, await res.json()], [200, { changed: true }]);
  assertEquals(f.kept(), "own");
  assertEquals(f.calls, ["sessionOf", "check"]);
});

Deno.test("changing the PIN without a token, or with one that Auth refuses, keeps no session", async () => {
  const body = { ...base, pin: "4711", new_pin: "8261" };
  for (
    const [headers, calls] of [
      [{}, ["check"]],
      [{ Authorization: "Bearer sb_publishable_x" }, ["check"]],
      [{ Authorization: "Bearer a.b.c" }, ["sessionOf", "check"]],
    ] as [Record<string, string>, string[]][]
  ) {
    const f = fakeDeps({ check: { status: "changed" }, sessionOf: null });
    const res = await handleCardSignIn(post(body, headers), f.deps);
    assertEquals([res.status, await res.json()], [200, { changed: true }]);
    assertEquals([f.kept(), f.calls], [null, calls]);
  }
});

Deno.test("a token that can't be checked: busy, before the PIN is looked at", async () => {
  const f = fakeDeps({ sessionOf: new DepError("no answer", undefined, 503) });
  const headers = { Authorization: "Bearer a.b.c" };
  const res = await handleCardSignIn(post({ ...base, pin: "4711", new_pin: "8261" }, headers), f.deps);
  assertEquals([res.status, await res.json()], [503, { error: "busy" }]);
  assertEquals(f.calls, ["sessionOf"]);
  const all = f.logs.join();
  assert(all.includes("own session"));
  for (const s of [PHONE, CARD, "4711", "8261", "a.b.c"]) assert(!all.includes(s));

  // Every other request does not use the token, so it does not depend on the check.
  const g = fakeDeps({ sessionOf: new DepError("no answer") });
  assertEquals((await handleCardSignIn(post({ ...base, pin: "4711" }, headers), g.deps)).status, 200);
  assert(!g.calls.includes("sessionOf"));
});

Deno.test("the session to keep, from Auth's answers as supabase-js gives them", async () => {
  const valid = token({ session_id: "s1", sub: "u", exp: NOW });
  const check = async (answer: () => Response | Promise<Response>, t = valid) => {
    const client = createClient("http://auth.test", "key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: () => Promise.resolve().then(answer) },
    });
    return sessionFromCheck(await client.auth.getUser(t), t);
  };
  const refusal = (status: number, error_code: string) => () =>
    Response.json({ code: status, error_code, msg: error_code }, { status });

  assertEquals(await check(() => Response.json({ id: "u" })), "s1");
  assertEquals(await check(() => Response.json({ id: "u" }), token({ sub: "u", exp: NOW })), null);
  for (const code of ["bad_jwt", "session_not_found", "session_expired", "user_not_found", "user_banned"]) {
    assertEquals(await check(refusal(403, code)), null);
  }
  for (
    const answer of [
      () => Promise.reject(new TypeError("no connection")),
      () => Promise.reject(new DOMException("too late", "TimeoutError")),
      refusal(429, "over_request_rate_limit"),
      refusal(500, "unexpected_failure"),
      () => new Response("<h1>Bad gateway</h1>", { status: 502 }),
      () => Response.json({ message: "Invalid API key" }, { status: 401 }),
      () => Response.json({}),
    ]
  ) await assertRejects(() => check(answer), DepError);
});

Deno.test("only complete requests", async () => {
  const bad = [
    null,
    [],
    {},
    { phone_secret: PHONE },
    { card_secret: CARD },
    { ...base, phone_secret: PHONE.toUpperCase() },
    { ...base, card_secret: CARD + "2" },
    { ...base, pin: 4711 },
    { ...base, pin: "47110" },
    { ...base, start_code: "123456" },
    { ...base, new_pin: "4711" },
    { ...base, pin: "4711", start_code: "123456", new_pin: "8261" },
  ];
  for (const b of bad) assertEquals(parseRequest(b), null);
  assert(parseRequest({ ...base, start_code: "123456", new_pin: "4711" }));
  const f = fakeDeps();
  assertEquals((await handleCardSignIn(post({}), f.deps)).status, 400);
  assertEquals((await handleCardSignIn(new Request("http://x"), f.deps)).status, 405);
  assertEquals(f.calls, []);
});

Deno.test("no secret, PIN or address in logs", async () => {
  const f = fakeDeps({ refresh: new DepError("boom") });
  await handleCardSignIn(post({ ...base, pin: "4711" }), f.deps);
  const all = f.logs.join();
  assert(all.includes("boom"));
  for (const s of [PHONE, CARD, "4711", "example.test", "r1"]) assert(!all.includes(s));
});
