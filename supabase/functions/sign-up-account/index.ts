// Entry point of the sign-up-account Edge Function (server#259): wires
// handler.ts to Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set
// by the Edge runtime. TURNSTILE_SECRET_KEY (optional): the Turnstile secret
// for the site key Office uses. Without it the function answers 503, unless
// SIGNUP_CAPTCHA=off skips the check on purpose. TURNSTILE_HOSTNAMES and
// SIGNUP_CLIENT_IP_HEADER (optional): see ../_shared/turnstile.ts.
import { createClient } from "@supabase/supabase-js";
import { clientIp, parseHostnames, turnstileCheck } from "../_shared/turnstile.ts";
import { DepError, type Deps, handleSignUpAccount } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const deps: Deps = {
  captcha: turnstileCheck(Deno.env.get("TURNSTILE_SECRET_KEY"), Deno.env.get("SIGNUP_CAPTCHA") === "off", {
    hostnames: parseHostnames(Deno.env.get("TURNSTILE_HOSTNAMES")),
  }),

  async claim(client) {
    const { error } = await admin.rpc("claim_signup_account", { p_client: client });
    if (error) throw new DepError(error.message, error.code);
  },

  async createAccount(email) {
    const { error } = await admin.auth.admin.createUser({ email, email_confirm: true });
    if (error) throw new DepError(error.message, error.code, error.status);
  },

  async confirmUnused(email) {
    const { data, error } = await admin.rpc("signup_unconfirmed_account", { p_email: email });
    if (error) throw new DepError(error.message, error.code);
    if (!data) return;
    const res = await admin.auth.admin.updateUserById(data as string, { email_confirm: true });
    if (res.error) throw new DepError(res.error.message, res.error.code, res.error.status);
  },

  log(message, details) {
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleSignUpAccount(req, deps, clientIp(req, Deno.env.get("SIGNUP_CLIENT_IP_HEADER"))));
