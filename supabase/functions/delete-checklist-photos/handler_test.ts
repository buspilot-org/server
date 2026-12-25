// Unit tests for the delete-checklist-photos handler (no database).
// Run: deno test supabase/functions/delete-checklist-photos/
import { assert, assertEquals } from "@std/assert";
import { BATCH, type Deps, handleDelete, MAX_BATCHES } from "./handler.ts";

/** A bucket with [files] to delete; remove() fails from the given call on. */
function fakeDeps(files: number, failAt = Infinity, stuck = false) {
  const calls = { left: Array.from({ length: files }, (_, i) => `${i}.jpg`), removes: 0, logs: "" };
  const deps: Deps = {
    due: (limit) => Promise.resolve(calls.left.slice(0, limit)),
    remove: (paths) => {
      if (++calls.removes >= failAt) return Promise.reject(new Error("storage is down"));
      const before = calls.left.length;
      if (!stuck) calls.left = calls.left.filter((f) => !paths.includes(f));
      return Promise.resolve(before - calls.left.length);
    },
    log: (m, d) => {
      calls.logs += `${m} ${JSON.stringify(d)}\n`;
    },
  };
  return { deps, calls };
}

const post = () => new Request("http://x/delete-checklist-photos", { method: "POST" });

Deno.test("nothing due: nothing removed, nothing logged", async () => {
  const { deps, calls } = fakeDeps(0);
  const res = await handleDelete(post(), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { done: true });
  assertEquals(calls.removes, 0);
  assertEquals(calls.logs, "");
});

Deno.test("deletes in batches until nothing is left", async () => {
  const { deps, calls } = fakeDeps(BATCH * 2 + 5);
  assertEquals(await (await handleDelete(post(), deps)).json(), { done: true });
  assertEquals(calls.left, []);
  assertEquals(calls.removes, 3);
  assert(!calls.logs.includes(".jpg"), "no file names in logs");
});

Deno.test("one call stays short and says that there is more", async () => {
  const { deps, calls } = fakeDeps(BATCH * MAX_BATCHES + 1);
  assertEquals(await (await handleDelete(post(), deps)).json(), { done: false });
  assertEquals(calls.left.length, 1);
});

Deno.test("Storage fails: failed; the rest stays for the next call", async () => {
  const { deps, calls } = fakeDeps(BATCH + 5, 2);
  const res = await handleDelete(post(), deps);
  assertEquals(res.status, 500);
  assertEquals(await res.json(), { error: "failed" });
  assertEquals(calls.left.length, 5);
});

Deno.test("Storage leaves the files without an error: failed, and not logged as deleted", async () => {
  const { deps, calls } = fakeDeps(3, Infinity, true);
  assertEquals((await handleDelete(post(), deps)).status, 500);
  assertEquals(calls.removes, 1);
  assert(calls.logs.includes('"files":0'));
});

Deno.test("only POST", async () => {
  const { deps, calls } = fakeDeps(1);
  assertEquals((await handleDelete(new Request("http://x"), deps)).status, 405);
  assertEquals(calls.left.length, 1);
});
