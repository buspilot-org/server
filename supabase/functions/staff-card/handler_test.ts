// Unit tests for the staff-card handler and its notice (no database).
// Run: deno test supabase/functions/staff-card/
import { assert, assertEquals } from "@std/assert";
import {
  type Action,
  canMail,
  type CardRequest,
  DepError,
  type Deps,
  handleStaffCard,
  type NoticeData,
  parseCardRequest,
} from "./handler.ts";
import { cardNotice } from "./notice.ts";

const OP = "a0000000-0000-4000-8000-000000000001";
const DRIVER = "b0000000-0000-4000-8000-000000000001";
const CARD = {
  id: "c0000000-0000-4000-8000-000000000001",
  card_number: "K7M2",
  card_secret: "ABCDEFGHJKLMNPQRSTUVWXYZ23",
  start_code: "012345",
  start_code_expires_at: "2027-01-01T00:00:00Z",
};
const NOTICE: NoticeData = {
  email: "d@example.test",
  by_name: "Sato",
  operator_name: { ja: "うみバス", en: "Umi Bus" },
};

function fakeDeps(
  opts: { user?: string | null; error?: Error; email?: string | null; mailError?: Error; mail?: boolean } = {},
) {
  const calls = { made: [] as [CardRequest, string][], mails: [] as [Action, string][], logs: "" };
  const deps: Deps = {
    getUserId: () => Promise.resolve(opts.user === undefined ? "editor" : opts.user),
    make: (req, by) => {
      calls.made.push([req, by]);
      if (opts.error) return Promise.reject(opts.error);
      return Promise.resolve({
        card: CARD,
        notice: { ...NOTICE, email: opts.email === undefined ? NOTICE.email : opts.email },
      });
    },
    notify: opts.mail === false ? undefined : (action, email) => {
      calls.mails.push([action, email]);
      return opts.mailError ? Promise.reject(opts.mailError) : Promise.resolve();
    },
    log: (m, d) => {
      calls.logs += `${m} ${JSON.stringify(d)}\n`;
    },
  };
  return { deps, calls };
}

function post(body: unknown): Request {
  return new Request("http://x/staff-card", {
    method: "POST",
    headers: { Authorization: "Bearer t" },
    body: JSON.stringify(body),
  });
}
const make = { action: "make_card", operator_id: OP, user_id: DRIVER };

Deno.test("a card: the secret and start code once, never cached; the driver is told", async () => {
  const { deps, calls } = fakeDeps();
  const res = await handleStaffCard(post(make), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { card: CARD });
  assertEquals(res.headers.get("Cache-Control"), "no-store");
  assertEquals(calls.made, [[{ action: "make_card", operatorId: OP, userId: DRIVER }, "editor"]]);
  assertEquals(calls.mails, [["make_card", "d@example.test"]]);
  assertEquals(calls.logs, "");
});

Deno.test("no mail without SMTP or without a real address", async () => {
  assertEquals((await handleStaffCard(post(make), fakeDeps({ mail: false }).deps)).status, 200);
  for (const email of [null, "x@bus-screen.buspilot.invalid"]) {
    const { deps, calls } = fakeDeps({ email });
    assertEquals((await handleStaffCard(post(make), deps)).status, 200);
    assertEquals(calls.mails, []);
  }
  assert(!canMail("a@b.INVALID"));
});

Deno.test("a failed mail: the card stays, no address in the logs", async () => {
  const { deps, calls } = fakeDeps({
    mailError: Object.assign(new Error("550 d@example.test"), { code: "EENVELOPE" }),
  });
  assertEquals((await handleStaffCard(post(make), deps)).status, 200);
  assert(calls.logs.includes("EENVELOPE"));
  assert(!calls.logs.includes("example.test"));
});

Deno.test("refusals", async () => {
  for (
    const [code, status, error] of [["42501", 403, "not_allowed"], ["BP409", 409, "not_possible"], [
      "BP429",
      429,
      "rate_limited",
    ], ["08006", 500, "failed"]] as const
  ) {
    const { deps, calls } = fakeDeps({ error: new DepError("x", code) });
    const res = await handleStaffCard(post(make), deps);
    assertEquals(res.status, status);
    assertEquals(await res.json(), { error });
    assertEquals(calls.mails, []);
  }
  const { deps, calls } = fakeDeps({ user: null });
  assertEquals((await handleStaffCard(post(make), deps)).status, 401);
  assertEquals((await handleStaffCard(new Request("http://x", { method: "GET" }), deps)).status, 405);
  assertEquals(calls.made, []);
});

Deno.test("parseCardRequest names the wrong field", () => {
  assertEquals(parseCardRequest(null), { ok: false, field: "body" });
  assertEquals(parseCardRequest({ ...make, action: "cancel" }), { ok: false, field: "action" });
  assertEquals(parseCardRequest({ ...make, operator_id: "1" }), { ok: false, field: "operator_id" });
  assertEquals(parseCardRequest({ ...make, user_id: 1 }), { ok: false, field: "user_id" });
});

Deno.test("the notice: who and where, on one line each, no code", () => {
  for (const action of ["make_card", "make_start_code"] as const) {
    const n = cardNotice(action, "d@example.test", { ...NOTICE, by_name: "Sa\nto" });
    assert(n.text.includes("うみバス") && n.text.includes("Umi Bus") && n.text.includes("Made by: Sa to"));
    assert(!/\b\d{6}\b/.test(n.text));
  }
  const bare = cardNotice("make_card", "d@example.test", { email: null, by_name: null, operator_name: null });
  assert(bare.text.startsWith("あなたのスタッフカードが作られました。"));
  assert(bare.text.includes("Made by: someone at your office"));
});
