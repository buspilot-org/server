// Unit tests for the register-shared-phone handler (no database).
// Run: deno test supabase/functions/register-shared-phone/
import { assert, assertEquals } from "@std/assert";
import { DepError, type Deps, handleRegister, MIN_ANSWER_MS, parseCode, type Registered } from "./handler.ts";

const PHONE: Registered = {
  phone_id: "f0000000-0000-4000-8000-000000000001",
  phone_secret: "ab".repeat(32),
  name: "Shelf 1",
  operator_id: "d0000000-0000-4000-8000-000000000001",
};

function fakeDeps(opts: { phone?: Registered | null; error?: Error } = {}) {
  const calls = { codes: [] as string[], slept: [] as number[], logs: "" };
  let clock = 0;
  const deps: Deps = {
    register: (code) => {
      calls.codes.push(code);
      clock += 100;
      if (opts.error) return Promise.reject(opts.error);
      return Promise.resolve(opts.phone === undefined ? PHONE : opts.phone);
    },
    log: (m, d) => {
      calls.logs += `${m} ${JSON.stringify(d)}\n`;
    },
    sleep: (ms) => {
      calls.slept.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  };
  return { deps, calls };
}

function post(body: unknown): Request {
  return new Request("http://x/register-shared-phone", { method: "POST", body: JSON.stringify(body) });
}

Deno.test("parseCode: as Office issues it, spaces and case do not matter", () => {
  assertEquals(parseCode({ code: "abcd-efgh-2345" }), "ABCDEFGH2345");
  assertEquals(parseCode({ code: " ABCD EFGH 2345 " }), "ABCDEFGH2345");
  assertEquals(parseCode({ code: "ABCD-EFGH" }), null);
  assertEquals(parseCode({ code: "A".repeat(41) }), null);
  assertEquals(parseCode({ code: 12 }), null);
  assertEquals(parseCode([]), null);
  assertEquals(parseCode(null), null);
});

Deno.test("a good code: the phone and its secret, never cached, nothing logged", async () => {
  const { deps, calls } = fakeDeps();
  const res = await handleRegister(post({ code: "abcd-efgh-2345" }), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), PHONE);
  assertEquals(res.headers.get("Cache-Control"), "no-store");
  assertEquals(calls.codes, ["ABCDEFGH2345"]);
  assertEquals(calls.slept, [MIN_ANSWER_MS - 100]);
  assertEquals(calls.logs, "");
});

Deno.test("a wrong, used or expired code: one answer, the same time", async () => {
  const { deps, calls } = fakeDeps({ phone: null });
  const res = await handleRegister(post({ code: "ABCD-EFGH-2345" }), deps);
  assertEquals(res.status, 400);
  assertEquals(await res.json(), { error: "invalid_code" });
  assertEquals(calls.slept, [MIN_ANSWER_MS - 100]);
});

Deno.test("the database fails: failed, logged without the code", async () => {
  const { deps, calls } = fakeDeps({ error: new DepError("connection lost", "08006") });
  const res = await handleRegister(post({ code: "ABCD-EFGH-2345" }), deps);
  assertEquals(res.status, 500);
  assertEquals(await res.json(), { error: "failed" });
  assert(calls.logs.includes("08006"));
  assert(!calls.logs.includes("ABCD"), "no code in logs");
});

Deno.test("bad requests never reach the database", async () => {
  const { deps, calls } = fakeDeps();
  assertEquals((await handleRegister(new Request("http://x", { method: "GET" }), deps)).status, 405);
  assertEquals((await handleRegister(new Request("http://x", { method: "OPTIONS" }), deps)).status, 200);
  assertEquals((await handleRegister(post({ nope: 1 }), deps)).status, 400);
  assertEquals((await handleRegister(new Request("http://x", { method: "POST", body: "{" }), deps)).status, 400);
  assertEquals(calls.codes, []);
});
