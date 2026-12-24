// Entry point of the card-sign-in Edge Function: wires handler.ts to Supabase.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge runtime
// (locally and hosted); nothing else is needed.
import { createClient } from "@supabase/supabase-js";
import { DepError, type Deps, handleCardSignIn, readToken, type Session, tokenRefused } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, serviceKey, options);

// For the check of a caller's token: a client that stops waiting for Auth
// before the phone gives up on this function (Crew: 30 seconds).
const CHECK_TIMEOUT_MS = 10_000;
const checker = createClient(url, serviceKey, {
  ...options,
  global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) }) },
});

type AuthResult = {
  data: { session: Session | null };
  error: { message: string; code?: string; status?: number } | null;
};

function sessionFrom({ data, error }: AuthResult): Session {
  if (error || !data.session) throw new DepError(error?.message ?? "no session", error?.code, error?.status);
  return { access_token: data.session.access_token, refresh_token: data.session.refresh_token };
}

const deps: Deps = {
  async check(req, keepSession) {
    const { data, error } = await admin.rpc("card_sign_in", {
      p_phone_secret: req.phoneSecret,
      p_card_secret: req.cardSecret,
      p_pin: req.pin ?? null,
      p_start_code: req.startCode ?? null,
      p_new_pin: req.newPin ?? null,
      p_keep_session: keepSession,
    });
    if (error) throw new DepError(error.message, error.code);
    return data;
  },

  async lendAddress(checked) {
    const { data, error } = await admin.rpc("lend_card_only_address", {
      p_user_id: checked.user_id,
      p_card_id: checked.card_id,
      p_pin_version: checked.pin_version,
    });
    if (error) throw new DepError(error.message, error.code);
    return data;
  },

  async returnAddress(checked, address) {
    const { error } = await admin.rpc("return_card_only_address", { p_user_id: checked.user_id, p_address: address });
    if (error) throw new DepError(error.message, error.code);
  },

  async signIn(email, userId) {
    const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
    if (error || !data.properties?.hashed_token) {
      throw new DepError(error?.message ?? "no link", error?.code, error?.status);
    }
    // Auth makes a new account when nobody has the address any more.
    if (data.user?.id !== userId) throw new DepError("the address is no longer this account's");
    // A client of its own: the session must not stick to the admin client.
    const client = createClient(url, serviceKey, options);
    return sessionFrom(
      await client.auth.verifyOtp({ type: "magiclink", token_hash: data.properties.hashed_token }),
    );
  },

  async record(sessionId, checked) {
    const { data, error } = await admin.rpc("record_card_session", {
      p_session_id: sessionId,
      p_card_id: checked.card_id,
      p_phone_id: checked.phone_id,
      p_user_id: checked.user_id,
      p_pin_version: checked.pin_version,
    });
    if (error) throw new DepError(error.message, error.code);
    return data === true;
  },

  async refresh(refreshToken) {
    const client = createClient(url, serviceKey, options);
    return sessionFrom(await client.auth.refreshSession({ refresh_token: refreshToken }));
  },

  async end(sessionId) {
    const { error } = await admin.rpc("end_card_session", { p_session_id: sessionId });
    if (error) throw new DepError(error.message, error.code);
  },

  async sessionOf(accessToken) {
    const { data, error } = await checker.auth.getUser(accessToken);
    if (error && tokenRefused(error)) return null;
    if (error || !data.user) throw new DepError(error?.message ?? "no user", error?.code, error?.status);
    return readToken(accessToken).sessionId;
  },

  log(message, details) {
    // No secrets, codes, PINs, tokens or addresses in logs.
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleCardSignIn(req, deps));
