import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { type Deps, handleSendEmail, verifySignature } from "./handler.ts";
import type { Mail } from "../_shared/smtp.ts";

const KEY = new Uint8Array(32).map((_, i) => i + 1);
const SECRET = "v1,whsec_" + btoa(String.fromCharCode(...KEY));
const NOW = 1_800_000_000_000;

async function sign(id: string, timestamp: number, body: string, key = KEY): Promise<string> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${id}.${timestamp}.${body}`)),
  );
  return "v1," + btoa(String.fromCharCode(...sig));
}

async function hookRequest(payload: unknown, opts: { timestamp?: number; key?: Uint8Array<ArrayBuffer> } = {}) {
  const body = JSON.stringify(payload);
  const timestamp = opts.timestamp ?? NOW / 1000;
  return new Request("http://localhost/send-auth-email", {
    method: "POST",
    headers: {
      "webhook-id": "msg_1",
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await sign("msg_1", timestamp, body, opts.key),
    },
    body,
  });
}

function fakeDeps(overrides: Partial<Deps> = {}) {
  const sent: Mail[] = [];
  const logs: { message: string; details?: Record<string, unknown> }[] = [];
  const deps: Deps = {
    secret: SECRET,
    send: (mail) => {
      sent.push(mail);
      return Promise.resolve();
    },
    officeUrl: "https://office.example",
    now: () => NOW,
    log: (message, details) => logs.push({ message, details }),
    ...overrides,
  };
  return { deps, sent, logs };
}

const codePayload = (kind = "magiclink") => ({
  user: { email: "driver@example.org", user_metadata: {} },
  email_data: { token: "482913", email_action_type: kind, site_url: "https://auth.example/auth/v1" },
});

Deno.test("sign-in code: HTML and plain text to the user", async () => {
  const { deps, sent } = fakeDeps();
  const res = await handleSendEmail(await hookRequest(codePayload()), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), {});
  assertEquals(sent.length, 1);
  assertEquals(sent[0].to, "driver@example.org");
  assertEquals(sent[0].subject, "Buspilotのログインコード / Buspilot sign-in code");
  assertStringIncludes(sent[0].html!, "482913");
  assertStringIncludes(sent[0].text, "482913");
});

Deno.test("signup (account not confirmed yet) gets the code email too", async () => {
  const { deps, sent } = fakeDeps();
  assertEquals((await handleSendEmail(await hookRequest(codePayload("signup")), deps)).status, 200);
  assertStringIncludes(sent[0].text, "482913");
});

Deno.test("invite: operator name from the user metadata", async () => {
  const { deps, sent } = fakeDeps();
  const payload = {
    user: { email: "new@example.org", user_metadata: { invited_to_ja: "北野バス", invited_to_en: "Kitano Bus" } },
    email_data: { token: "111111", email_action_type: "invite", site_url: "https://auth.example/auth/v1" },
  };
  assertEquals((await handleSendEmail(await hookRequest(payload), deps)).status, 200);
  // Office's address from OFFICE_URL, never the hook's site_url (Auth's own URL).
  assertStringIncludes(sent[0].text, "https://office.example");
  assert(!sent[0].text.includes("auth.example") && !sent[0].html!.includes("auth.example"));
  assertEquals(sent[0].subject, "Buspilotへの招待 / Invitation to Buspilot");
  assertStringIncludes(sent[0].text, "「北野バス」の");
  assertStringIncludes(sent[0].html!, "of Kitano Bus");
  assert(!sent[0].text.includes("111111"), "the invitation carries no code");
});

Deno.test("other email types are refused and nothing is sent", async () => {
  for (const kind of ["recovery", "email_change", "reauthentication", "email"]) {
    const { deps, sent, logs } = fakeDeps();
    const res = await handleSendEmail(await hookRequest(codePayload(kind)), deps);
    assertEquals(res.status, 400);
    assertEquals((await res.json()).error.http_code, 400);
    assertEquals(sent.length, 0);
    assertEquals(logs[0].details, { kind });
  }
});

Deno.test("bad, stale or missing signatures are refused", async () => {
  const other = new Uint8Array(32).fill(9);
  const cases = [
    await hookRequest(codePayload(), { key: other }),
    await hookRequest(codePayload(), { timestamp: NOW / 1000 - 301 }),
    await hookRequest(codePayload(), { timestamp: NOW / 1000 + 301 }),
    new Request("http://localhost/", { method: "POST", body: JSON.stringify(codePayload()) }),
  ];
  for (const req of cases) {
    const { deps, sent } = fakeDeps();
    assertEquals((await handleSendEmail(req, deps)).status, 401);
    assertEquals(sent.length, 0);
  }
});

Deno.test("a changed body fails the signature", async () => {
  const req = await hookRequest(codePayload());
  const forged = new Request(req.url, {
    method: "POST",
    headers: req.headers,
    body: JSON.stringify({ ...codePayload(), user: { email: "other@example.org" } }),
  });
  const { deps, sent } = fakeDeps();
  assertEquals((await handleSendEmail(forged, deps)).status, 401);
  assertEquals(sent.length, 0);
});

Deno.test("verifySignature accepts any matching v1 signature and the bare whsec_ form", async () => {
  const body = "{}";
  const good = await sign("id", NOW / 1000, body);
  const headers = new Headers({
    "webhook-id": "id",
    "webhook-timestamp": String(NOW / 1000),
    "webhook-signature": `v1,AAAA ${good}`,
  });
  assert(await verifySignature(SECRET, headers, body, NOW));
  assert(await verifySignature(SECRET.slice(3), headers, body, NOW));
  assert(!await verifySignature("v1,whsec_", headers, body, NOW));
  assert(!await verifySignature("v1,whsec_!!", headers, body, NOW));
});

Deno.test("not set up: refused with a message", async () => {
  for (const overrides of [{ secret: undefined }, { send: undefined }]) {
    const { deps, logs } = fakeDeps(overrides);
    const res = await handleSendEmail(await hookRequest(codePayload()), deps);
    assertEquals(res.status, 500);
    assertEquals(logs.length, 1);
  }
});

Deno.test("invite without OFFICE_URL: refused, nothing sent; codes still work", async () => {
  const invite = {
    user: { email: "new@example.org", user_metadata: {} },
    email_data: { token: "1", email_action_type: "invite" },
  };
  const { deps, sent } = fakeDeps({ officeUrl: undefined });
  assertEquals((await handleSendEmail(await hookRequest(invite), deps)).status, 500);
  assertEquals(sent.length, 0);
  assertEquals((await handleSendEmail(await hookRequest(codePayload()), deps)).status, 200);
});

Deno.test("the send gets the deadline", async () => {
  let deadline = 0;
  const { deps } = fakeDeps({
    send: (_mail, ms) => {
      deadline = ms;
      return Promise.resolve();
    },
  });
  await handleSendEmail(await hookRequest(codePayload()), deps);
  assert(deadline > 0 && deadline <= 4000, "answers before Auth's 5 seconds");
});

Deno.test("send failure: 500, logged with codes only", async () => {
  const { deps, logs } = fakeDeps({
    send: () =>
      Promise.reject(Object.assign(new Error("550 5.7.1 driver@example.org not allowed"), {
        code: "EENVELOPE",
        responseCode: 550,
        command: "RCPT TO",
      })),
  });
  const res = await handleSendEmail(await hookRequest(codePayload()), deps);
  assertEquals(res.status, 500);
  assertEquals(logs[0].details, { kind: "magiclink", code: "EENVELOPE", responseCode: 550, command: "RCPT TO" });
  assert(!JSON.stringify(logs).includes("driver@example.org"));
});

Deno.test("invalid payloads", async () => {
  const payloads = [
    {},
    { user: { email: "" }, email_data: { email_action_type: "magiclink", token: "1" } },
    { user: { email: "a@example.org" }, email_data: { email_action_type: "magiclink" } },
  ];
  for (const payload of payloads) {
    const { deps, sent } = fakeDeps();
    assertEquals((await handleSendEmail(await hookRequest(payload), deps)).status, 400);
    assertEquals(sent.length, 0);
  }
  const { deps } = fakeDeps();
  assertEquals((await handleSendEmail(new Request("http://localhost/", { method: "GET" }), deps)).status, 405);
});

Deno.test("nothing is sent to a made-up address (server#393)", async () => {
  for (const kind of ["magiclink", "signup", "invite"]) {
    for (const email of ["driver-1@no-email.buspilot.invalid", "bus-1@bus-screen.buspilot.INVALID", "a@b.invalid."]) {
      const { deps, sent, logs } = fakeDeps();
      const res = await handleSendEmail(await hookRequest({ ...codePayload(kind), user: { email } }), deps);
      assertEquals((await res.json()).error.http_code, 400);
      assertEquals(sent, []);
      assert(!JSON.stringify(logs).toLowerCase().includes(".invalid"));
    }
  }
});
