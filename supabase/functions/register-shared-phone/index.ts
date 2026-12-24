// Entry point of the register-shared-phone Edge Function: wires handler.ts to
// Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge
// runtime (locally and hosted); nothing else is needed.
import { createClient } from "@supabase/supabase-js";
import { DepError, type Deps, handleRegister } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const deps: Deps = {
  async register(code) {
    const { data, error } = await admin.rpc("register_shared_phone", { p_code: code });
    if (error) throw new DepError(error.message, error.code);
    return data;
  },

  log(message, details) {
    // No codes or secrets in logs.
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleRegister(req, deps));
