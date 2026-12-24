// Unit tests for the invite-staff handler (no database).
// Run: deno test supabase/functions/invite-staff/
import { assertEquals } from "@std/assert";
import {
  type AddResult,
  DepError,
  type Deps,
  handleInvite,
  type InviteRequest,
  MIN_ANSWER_MS,
  parseInviteRequest,
} from "./handler.ts";

const OP = "d0000000-0000-4000-8000-000000000001";
const OWNER = "a0000000-0000-4000-8000-000000000001";

interface Calls {
  add: Array<{ req: InviteRequest; by: string; after: boolean }>;
  slept: number[];
  invite: Array<{ email: string; data: Record<string, string> }>;
  finished: string[];
  notified: Array<{ email: string; role: string; name: { ja?: string; en?: string } }>;
  logs: string[];
}

function fakeDeps(opts: {
  user?: string | null;
  add?: AddResult[] | DepError;
  invite?: DepError;
  name?: { ja?: string; en?: string };
  notify?: Error | "off";
  background?: Promise<void>[];
} = {}): { deps: Deps; calls: Calls } {
  const calls: Calls = { add: [], invite: [], finished: [], notified: [], logs: [], slept: [] };
  let clock = 0;
  const results = Array.isArray(opts.add) ? [...opts.add] : ["added" as AddResult];
  const deps: Deps = {
    getUserId: (token) => Promise.resolve(token === "good" ? (opts.user === undefined ? OWNER : opts.user) : null),
    addStaff: (req, by, after) => {
      calls.add.push({ req, by, after });
      clock += 50;
      if (opts.add instanceof DepError) return Promise.reject(opts.add);
      return Promise.resolve(results.shift() ?? "added");
    },
    operatorName: () => Promise.resolve(opts.name ?? { ja: "北野デモ国際学校", en: "Kitano Demo School" }),
    invite: (email, data) => {
      calls.invite.push({ email, data });
      clock += 800;
      if (opts.invite) return Promise.reject(opts.invite);
      return Promise.resolve("new-user-id");
    },
    notifyAdded: opts.notify === "off" ? undefined : (email, role, name) => {
      calls.notified.push({ email, role, name });
      // The send takes time on the fake clock, from the next task on.
      return new Promise((resolve, reject) =>
        setTimeout(() => {
          clock += 700;
          if (opts.notify instanceof Error) reject(opts.notify);
          else resolve();
        }, 0)
      );
    },
    background: opts.background ? (work) => void opts.background!.push(work) : undefined,
    finishInvite: (id) => {
      calls.finished.push(id);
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

function post(body: unknown, token: string | null = "good"): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request("http://localhost/invite-staff", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const VALID = { operator_id: OP, email: " New.Person@Example.ORG ", role: "driver" };

Deno.test("parseInviteRequest validates and normalises", () => {
  assertEquals(parseInviteRequest(VALID), {
    ok: true,
    value: { operatorId: OP, email: "new.person@example.org", role: "driver", displayName: null },
  });
  assertEquals(parseInviteRequest({ ...VALID, display_name: "  Sato   Hanako " }), {
    ok: true,
    value: { operatorId: OP, email: "new.person@example.org", role: "driver", displayName: "Sato Hanako" },
  });
  assertEquals(parseInviteRequest({ ...VALID, display_name: "  " }).ok, true);
  assertEquals(parseInviteRequest(null), { ok: false, field: "body" });
  assertEquals(parseInviteRequest([]), { ok: false, field: "body" });
  assertEquals(parseInviteRequest({ ...VALID, operator_id: "x" }), { ok: false, field: "operator_id" });
  assertEquals(parseInviteRequest({ ...VALID, email: "nope" }), { ok: false, field: "email" });
  assertEquals(parseInviteRequest({ ...VALID, email: 42 }), { ok: false, field: "email" });
  // Made-up addresses: bus screens, drivers without an address (server#393).
  for (const email of ["driver-1@no-email.buspilot.invalid", "a@B.INVALID", "a@b.invalid.", "a@b.invalid.."]) {
    assertEquals(parseInviteRequest({ ...VALID, email }), { ok: false, field: "email" });
  }
  assertEquals(parseInviteRequest({ ...VALID, email: "a@notinvalid.example" }).ok, true);
  assertEquals(parseInviteRequest({ ...VALID, role: "admin" }), { ok: false, field: "role" });
  assertEquals(parseInviteRequest({ ...VALID, display_name: "x".repeat(61) }), { ok: false, field: "display_name" });
  assertEquals(parseInviteRequest({ ...VALID, display_name: "a\u0007b" }), { ok: false, field: "display_name" });
  assertEquals(parseInviteRequest({ ...VALID, display_name: 5 }), { ok: false, field: "display_name" });
  assertEquals(parseInviteRequest({ ...VALID, display_name: "a\u0085b" }), { ok: false, field: "display_name" });
  // 60 Japanese characters are fine (counted as characters, not bytes).
  assertEquals(parseInviteRequest({ ...VALID, display_name: "あ".repeat(60) }).ok, true);
});

Deno.test("OPTIONS answers CORS preflight", async () => {
  const { deps } = fakeDeps();
  const res = await handleInvite(new Request("http://localhost/", { method: "OPTIONS" }), deps);
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Access-Control-Allow-Methods"), "POST, OPTIONS");
});

Deno.test("only POST", async () => {
  const { deps } = fakeDeps();
  const res = await handleInvite(new Request("http://localhost/", { method: "GET" }), deps);
  assertEquals(res.status, 405);
});

Deno.test("needs a signed-in user", async () => {
  const { deps, calls } = fakeDeps();
  assertEquals((await handleInvite(post(VALID, null), deps)).status, 401);
  assertEquals((await handleInvite(post(VALID, "bad"), deps)).status, 401);
  const anon = fakeDeps({ user: null });
  assertEquals((await handleInvite(post(VALID), anon.deps)).status, 401);
  assertEquals(calls.add.length, 0);
});

Deno.test("bad bodies are 400 with the field", async () => {
  const { deps, calls } = fakeDeps();
  const res = await handleInvite(post("{not json"), deps);
  assertEquals(res.status, 400);
  const res2 = await handleInvite(post({ ...VALID, role: "boss" }), deps);
  assertEquals(await res2.json(), { error: "invalid_request", field: "role" });
  assertEquals(calls.add.length, 0);
});

Deno.test("existing account: added without an invite email, with the notice", async () => {
  const { deps, calls } = fakeDeps({ add: ["added"] });
  const res = await handleInvite(post({ ...VALID, display_name: "Sato" }), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "added" });
  assertEquals(calls.add.length, 1);
  assertEquals(calls.add[0].by, OWNER);
  assertEquals(calls.add[0].req.displayName, "Sato");
  assertEquals(calls.invite.length, 0);
  assertEquals(calls.notified, [{
    email: "new.person@example.org",
    role: "driver",
    name: { ja: "北野デモ国際学校", en: "Kitano Demo School" },
  }]);
});

Deno.test("existing account: the notice carries a short one-line name", async () => {
  const long = "Ａ".repeat(70);
  const { deps, calls } = fakeDeps({ add: ["added"], name: { ja: ` 北野\n  学校 ` } });
  await handleInvite(post(VALID), deps);
  assertEquals(calls.notified[0].name, { ja: "北野 学校", en: "北野 学校" });
  const other = fakeDeps({ add: ["added"], name: { en: long } });
  await handleInvite(post(VALID), other.deps);
  assertEquals([...other.calls.notified[0].name.ja!].length, 60);
});

Deno.test("existing account: a failed notice is logged, still added", async () => {
  const err = Object.assign(new Error("550 <new.person@example.org>: Recipient address rejected"), {
    code: "EENVELOPE",
    responseCode: 550,
    command: "RCPT TO",
  });
  const logged: unknown[] = [];
  const { deps, calls } = fakeDeps({ add: ["added"], notify: err });
  const log = deps.log;
  deps.log = (m, d) => {
    logged.push(d);
    log(m, d);
  };
  const res = await handleInvite(post(VALID), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "added" });
  assertEquals(calls.logs, ["invite-staff could not send the notice to an existing account"]);
  assertEquals(logged, [{ code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }]);
});

Deno.test("existing account: with a background, the notice is sent after the answer", async () => {
  const pending: Promise<void>[] = [];
  const { deps, calls } = fakeDeps({ add: ["added"], background: pending });
  await handleInvite(post(VALID), deps);
  assertEquals(calls.slept, [MIN_ANSWER_MS - 50]);
  assertEquals(pending.length, 1);
  await Promise.all(pending);
  assertEquals(calls.notified.length, 1);
});

Deno.test("existing account: no SMTP, added without any email", async () => {
  const { deps, calls } = fakeDeps({ add: ["added"], notify: "off" });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(await res.json(), { status: "added" });
  assertEquals(calls.notified.length, 0);
  assertEquals(calls.logs, []);
});

Deno.test("already staff: no email", async () => {
  const { deps, calls } = fakeDeps({ add: ["already_staff"] });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(await res.json(), { status: "already_staff" });
  assertEquals(calls.invite.length, 0);
  assertEquals(calls.notified.length, 0);
});

Deno.test("new address: invite email, then added (same answer as for an existing account)", async () => {
  const { deps, calls } = fakeDeps({ add: ["no_account", "added"] });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "added" });
  assertEquals(calls.invite, [{
    email: "new.person@example.org",
    data: { invited_to_ja: "北野デモ国際学校", invited_to_en: "Kitano Demo School" },
  }]);
  assertEquals(calls.finished, ["new-user-id"]);
  assertEquals(calls.add.map((a) => a.after), [false, true]);
  assertEquals(calls.notified.length, 0);
});

Deno.test("new address: confirming the user fails, still added and logged", async () => {
  const { deps, calls } = fakeDeps({ add: ["no_account", "added"] });
  deps.finishInvite = () => Promise.reject(new Error("auth down"));
  const res = await handleInvite(post(VALID), deps);
  assertEquals(await res.json(), { status: "added" });
  assertEquals(calls.logs, ["invite-staff could not confirm the new user or clear invite metadata"]);
  assertEquals(calls.add.map((a) => a.after), [false, true]);
});

Deno.test("answers take the same minimum time with or without an invitation email", async () => {
  const existing = fakeDeps({ add: ["added"] });
  await handleInvite(post(VALID), existing.deps);
  const fresh = fakeDeps({ add: ["no_account", "added"] });
  await handleInvite(post(VALID), fresh.deps);
  assertEquals(existing.calls.slept, [MIN_ANSWER_MS - 750]);
  assertEquals(fresh.calls.slept, [MIN_ANSWER_MS - 900]);
  const refused = fakeDeps({ add: new DepError("no", "42501") });
  await handleInvite(post(VALID), refused.deps);
  assertEquals(refused.calls.slept, [MIN_ANSWER_MS - 50]);
  const bad = fakeDeps();
  await handleInvite(post({ ...VALID, role: "boss" }), bad.deps);
  assertEquals(bad.calls.slept, [MIN_ANSWER_MS]);
  // A slow email: rounded up to the next step, not answered at once.
  const slow = fakeDeps({ add: ["no_account", "added"] });
  let c = 0;
  slow.deps.now = () => c;
  slow.deps.invite = () => {
    c += MIN_ANSWER_MS + 500;
    return Promise.resolve("id");
  };
  await handleInvite(post(VALID), slow.deps);
  assertEquals(slow.calls.slept, [MIN_ANSWER_MS - 500]);
});

Deno.test("operator name falls back to the other language", async () => {
  const { deps, calls } = fakeDeps({ add: ["no_account", "added"], name: { en: "Only English" } });
  await handleInvite(post(VALID), deps);
  assertEquals(calls.invite[0].data, { invited_to_ja: "Only English", invited_to_en: "Only English" });
});

Deno.test("account created in the meantime: added anyway", async () => {
  const { deps, calls } = fakeDeps({
    add: ["no_account", "added"],
    invite: new DepError("exists", "email_exists", 422),
  });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(await res.json(), { status: "added" });
  assertEquals(calls.finished.length, 0);
});

Deno.test("not an owner: 403", async () => {
  const { deps, calls } = fakeDeps({ add: new DepError("no", "42501") });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(res.status, 403);
  assertEquals(await res.json(), { error: "not_allowed" });
  assertEquals(calls.invite.length, 0);
});

Deno.test("invitation quota: 429", async () => {
  const { deps, calls } = fakeDeps({ add: new DepError("too many", "BP429") });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(res.status, 429);
  assertEquals(await res.json(), { error: "rate_limited" });
  assertEquals(calls.invite.length, 0);
});

Deno.test("long operator names are cut to 60 characters in the email", async () => {
  const { deps, calls } = fakeDeps({
    add: ["no_account", "added"],
    name: { ja: "長".repeat(80), en: "  Short   name " },
  });
  await handleInvite(post(VALID), deps);
  assertEquals(calls.invite[0].data, { invited_to_ja: "長".repeat(60), invited_to_en: "Short name" });
});

Deno.test("email rate limit: 429", async () => {
  const { deps } = fakeDeps({
    add: ["no_account"],
    invite: new DepError("rate", "over_email_send_rate_limit", 429),
  });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(res.status, 429);
});

Deno.test("other failures: 500 and a log without personal data", async () => {
  const { deps, calls } = fakeDeps({
    add: ["no_account"],
    invite: new DepError("smtp down", "unexpected_failure", 500),
  });
  const res = await handleInvite(post(VALID), deps);
  assertEquals(res.status, 500);
  assertEquals(await res.json(), { error: "failed" });
  assertEquals(calls.logs, ["invite-staff failed"]);
});
