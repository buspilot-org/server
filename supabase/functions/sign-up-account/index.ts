// Entry point of the sign-up-account Edge Function (server#259): wires
// handler.ts to Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set
// by the Edge runtime. TURNSTILE_SECRET_KEY (optional): the Turnstile secret
// for the site key Office uses; without it the Turnstile check is skipped.
import { createClient } from "@supabase/supabase-js";
import { remoteIp, turnstileCheck } from "../_shared/turnstile.ts";
import { DepError, type Deps, handleSignUpAccount } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const deps: Deps = {
  captcha: turnstileCheck(Deno.env.get("TURNSTILE_SECRET_KEY")),

  async claim() {
    const { error } = await admin.rpc("claim_signup_account");
    if (error) throw new DepError(error.message, error.code);
  },

  async createAccount(email) {
    const { error } = await admin.auth.admin.createUser({ email, email_confirm: true });
    if (error) throw new DepError(error.message, error.code, error.status);
  },

  log(message, details) {
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleSignUpAccount(req, deps, remoteIp(req)));
