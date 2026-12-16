// Unit tests for the bus-screen-sign-in handler (no database).
// Run: deno test supabase/functions/bus-screen-sign-in/
import { assert, assertEquals } from "@std/assert";
import { type Attached, type Claim, DepError, type Deps, handleSignIn, MIN_ANSWER_MS, parseCode } from "./handler.ts";

const CLAIM: Claim = {
  operatorId: "d0000000-0000-4000-8000-000000000001",
  vehicleId: "e0000000-0000-4000-8000-000000000001",
  createdBy: "a0000000-0000-4000-8000-000000000001",
};
const ATTACHED: Attached = {
  device_id: "bps-0123456789abcdef0123456789abcdef",
  vehicle: { id: CLAIM.vehicleId, name: "Bus 2" },
  operator: { id: CLAIM.operatorId, name: { ja: "テスト交通" } },
};

interface Calls {
  claimed: string[];
  created: string[];
  attached: string[];
  deleted: string[];
  signedIn: string[];
  slept: number[];
  logs: string;
}

function fakeDeps(opts: { claim?: Claim | null; attach?: DepError; signIn?: DepError } = {}): { deps: Deps; calls: Calls } {
  const calls: Calls = { claimed: [], created: [], attached: [], deleted: [], signedIn: [], slept: [], logs: "" };
  let clock = 0;
  const deps: Deps = {
    claim: (code) => {
      calls.claimed.push(code);
      clock += 100;
      return Promise.resolve(opts.claim === undefined ? CLAIM : opts.claim);
    },
    createUser: (email) => {
      calls.created.push(email);
      return Promise.resolve("u1");
    },
    attach: (userId) => {
      calls.attached.push(userId);
      return opts.attach ? Promise.reject(opts.attach) : Promise.resolve(ATTACHED);
    },
    signIn: (email) => {
      calls.signedIn.push(email);
      return opts.signIn
        ? Promise.reject(opts.signIn)
        : Promise.resolve({ access_token: "at", refresh_token: "rt", expires_at: 1 });
    },
    deleteUser: (id) => {
      calls.deleted.push(id);
      return Promise.resolve();
    },
    randomId: () => "r1",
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
  return new Request("http://x/bus-screen-sign-in", { method: "POST", body: JSON.stringify(body) });
}

Deno.test("parseCode: as Office shows it, spaces and case do not matter", () => {
  assertEquals(parseCode({ code: "abcd-efgh-2345" }), "ABCDEFGH2345");
  assertEquals(parseCode({ code: " ABCD EFGH 2345 " }), "ABCDEFGH2345");
  assertEquals(parseCode({ code: "ABCD-EFGH" }), null);
  assertEquals(parseCode({ code: 12 }), null);
  assertEquals(parseCode([]), null);
});

Deno.test("a good code: the session, the device ID, the bus", async () => {
  const { deps, calls } = fakeDeps();
  const res = await handleSignIn(post({ code: "ABCD-EFGH-2345" }), deps);
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.session, { access_token: "at", refresh_token: "rt", expires_at: 1 });
  assertEquals(body.device_id, ATTACHED.device_id);
  assertEquals(body.vehicle.name, "Bus 2");
  assertEquals(calls.claimed, ["ABCDEFGH2345"]);
  assertEquals(calls.created, ["bus-r1@bus-screen.buspilot.invalid"]);
  assertEquals(calls.attached, ["u1"]);
  assertEquals(calls.signedIn, calls.created);
  assertEquals(calls.deleted, []);
});

Deno.test("a wrong, used or expired code: one answer, no account made, the same time", async () => {
  const { deps, calls } = fakeDeps({ claim: null });
  const res = await handleSignIn(post({ code: "ABCD-EFGH-2345" }), deps);
  assertEquals(res.status, 400);
  assertEquals(await res.json(), { error: "invalid_code" });
  assertEquals(calls.created, []);
  assertEquals(calls.slept, [MIN_ANSWER_MS - 100]);
});

Deno.test("attaching fails: the new account is deleted again", async () => {
  const { deps, calls } = fakeDeps({ attach: new DepError("vehicle not found or not active", "22023") });
  const res = await handleSignIn(post({ code: "ABCD-EFGH-2345" }), deps);
  assertEquals(res.status, 500);
  assertEquals(calls.deleted, ["u1"]);
  assert(!calls.logs.includes("ABCD"), "no code in logs");
});

Deno.test("no session: failed, no tokens or code in logs", async () => {
  const { deps, calls } = fakeDeps({ signIn: new DepError("otp expired") });
  const res = await handleSignIn(post({ code: "ABCD-EFGH-2345" }), deps);
  assertEquals(res.status, 500);
  assert(!calls.logs.includes("ABCDEFGH2345"));
});

Deno.test("bad requests", async () => {
  const { deps } = fakeDeps();
  assertEquals((await handleSignIn(new Request("http://x", { method: "GET" }), deps)).status, 405);
  assertEquals((await handleSignIn(post({ nope: 1 }), deps)).status, 400);
  assertEquals(
    (await handleSignIn(new Request("http://x", { method: "POST", body: "{" }), deps)).status,
    400,
  );
});
