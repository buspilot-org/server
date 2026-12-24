// Unit tests for the add-driver handler (no database).
// Run: deno test supabase/functions/add-driver/
import { assert, assertEquals } from "@std/assert";
import { type AddRequest, DepError, type Deps, handleAddDriver, madeUpAddress, parseAddRequest } from "./handler.ts";

const OP = "a0000000-0000-4000-8000-000000000001";
const VALID = { operator_id: OP, display_name: " 佐藤  花子 " };

function fakeDeps(o: { user?: string | null; mayAdd?: Error; create?: Error; add?: Error; remove?: Error } = {}) {
  const calls: string[] = [];
  const requests: [AddRequest, string][] = [];
  let logs = "";
  const step = <T>(name: string, value: T, err?: Error): Promise<T> => {
    calls.push(name);
    return err ? Promise.reject(err) : Promise.resolve(value);
  };
  const deps: Deps = {
    getUserId: () => Promise.resolve(o.user === undefined ? "owner" : o.user),
    mayAdd: (req, by) => {
      requests.push([req, by]);
      return step("mayAdd", undefined, o.mayAdd);
    },
    createUser: (email) => step(`create ${email}`, "u1", o.create),
    add: (id) => step(`add ${id}`, undefined, o.add),
    deleteUser: (id) => step(`delete ${id}`, undefined, o.remove),
    randomId: () => "r",
    log: (m, d) => {
      logs += `${m} ${JSON.stringify(d)}\n`;
    },
  };
  return { deps, calls, requests, logs: () => logs };
}

function post(body: unknown, headers: Record<string, string> = { Authorization: "Bearer t" }): Request {
  return new Request("http://x/add-driver", { method: "POST", headers, body: JSON.stringify(body) });
}

Deno.test("adds a driver by name; the address stays inside", async () => {
  const f = fakeDeps();
  const res = await handleAddDriver(post(VALID), f.deps);
  assertEquals([res.status, await res.json()], [200, { status: "added", user_id: "u1" }]);
  assertEquals(f.requests, [[{ operatorId: OP, displayName: "佐藤 花子" }, "owner"]]);
  assertEquals(f.calls, ["mayAdd", `create ${madeUpAddress("r")}`, "add u1"]);
  assert(madeUpAddress("r").endsWith(".invalid"));
  assertEquals(f.logs(), "");
});

Deno.test("no account is made for someone who may not add one", async () => {
  for (const [code, status] of [["42501", 403], ["BP429", 429], ["XX000", 500]] as const) {
    const f = fakeDeps({ mayAdd: new DepError("no", code) });
    assertEquals((await handleAddDriver(post(VALID), f.deps)).status, status);
    assertEquals(f.calls, ["mayAdd"]);
  }
  for (const [user, headers] of [[null, { Authorization: "Bearer t" }], ["owner", {}]] as const) {
    const f = fakeDeps({ user });
    assertEquals((await handleAddDriver(post(VALID, headers), f.deps)).status, 401);
    assertEquals(f.calls, []);
  }
});

Deno.test("an account that could not be added is deleted", async () => {
  const f = fakeDeps({ add: new DepError("no longer an owner", "42501") });
  assertEquals((await handleAddDriver(post(VALID), f.deps)).status, 403);
  assertEquals(f.calls.slice(2), ["add u1", "delete u1"]);

  const g = fakeDeps({ add: new DepError("x", "XX000"), remove: new DepError("y", "unexpected") });
  assertEquals((await handleAddDriver(post(VALID), g.deps)).status, 500);
  assert(g.logs().includes("u1") && !g.logs().includes(".invalid") && !g.logs().includes("花子"));
});

Deno.test("parseAddRequest", () => {
  assertEquals(parseAddRequest(null), { ok: false, field: "body" });
  assertEquals(parseAddRequest({ ...VALID, operator_id: "x" }), { ok: false, field: "operator_id" });
  for (const display_name of [undefined, null, 5, "", " \n ", "x".repeat(61), "a\u0007b", "a\u0085b"]) {
    assertEquals(parseAddRequest({ ...VALID, display_name }), { ok: false, field: "display_name" });
  }
  assertEquals(parseAddRequest({ ...VALID, display_name: "あ".repeat(60) }).ok, true);
});

Deno.test("methods and body", async () => {
  const f = fakeDeps();
  assertEquals((await handleAddDriver(new Request("http://x/", { method: "OPTIONS" }), f.deps)).status, 200);
  assertEquals((await handleAddDriver(new Request("http://x/"), f.deps)).status, 405);
  const bad = new Request("http://x/", { method: "POST", headers: { Authorization: "Bearer t" }, body: "{" });
  assertEquals((await handleAddDriver(bad, f.deps)).status, 400);
  assertEquals(f.calls, []);
});
