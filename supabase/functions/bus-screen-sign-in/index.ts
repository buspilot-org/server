// Entry point of the bus-screen-sign-in Edge Function: wires handler.ts to
// Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge
// runtime (locally and hosted); nothing else is needed.
import { createClient } from "@supabase/supabase-js";
import { type Claim, DepError, type Deps, handleSignIn } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, serviceKey, options);

const deps: Deps = {
  async claim(code) {
    const { data, error } = await admin.rpc("claim_bus_screen_code", { p_code: code });
    if (error) throw new DepError(error.message, error.code);
    if (!data) return null;
    const d = data as Record<string, string | null>;
    return { operatorId: d.operator_id!, vehicleId: d.vehicle_id!, createdBy: d.created_by } satisfies Claim;
  },

  async createUser(email) {
    const { data, error } = await admin.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { bus_screen: true },
    });
    if (error || !data.user) throw new DepError(error?.message ?? "no user", error?.code, error?.status);
    return data.user.id;
  },

  async attach(userId, claim) {
    const { data, error } = await admin.rpc("attach_bus_screen", {
      p_user_id: userId,
      p_vehicle_id: claim.vehicleId,
      p_created_by: claim.createdBy,
    });
    if (error) throw new DepError(error.message, error.code);
    return data;
  },

  async signIn(email) {
    const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
    if (error || !data.properties?.hashed_token) {
      throw new DepError(error?.message ?? "no link", error?.code, error?.status);
    }
    // A client of its own: the session must not stick to the admin client.
    const client = createClient(url, serviceKey, options);
    const { data: verified, error: verifyError } = await client.auth.verifyOtp({
      type: "magiclink",
      token_hash: data.properties.hashed_token,
    });
    if (verifyError || !verified.session) {
      throw new DepError(verifyError?.message ?? "no session", verifyError?.code, verifyError?.status);
    }
    const s = verified.session;
    return { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at ?? null };
  },

  async deleteUser(userId) {
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error) throw new DepError(error.message, error.code, error.status);
  },

  randomId() {
    return crypto.randomUUID();
  },

  log(message, details) {
    // No codes or tokens in logs.
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleSignIn(req, deps));
