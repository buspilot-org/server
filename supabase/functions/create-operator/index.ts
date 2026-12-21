// Entry point of the create-operator Edge Function (server#259): wires
// handler.ts to Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set
// by the Edge runtime. TURNSTILE_SECRET_KEY (optional): the Turnstile secret
// for the site key Office uses. Without it the function answers 503, unless
// SIGNUP_CAPTCHA=off skips the check on purpose.
import { createClient } from "@supabase/supabase-js";
import { clientIp, parseHostnames, turnstileCheck } from "../_shared/turnstile.ts";
import { DepError, type Deps, handleCreateOperator } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const deps: Deps = {
  async getUserId(token) {
    const { data, error } = await admin.auth.getUser(token);
    const user = data?.user;
    if (error || !user || user.is_anonymous || !user.email_confirmed_at) return null;
    return user.id;
  },

  captcha: turnstileCheck(Deno.env.get("TURNSTILE_SECRET_KEY"), Deno.env.get("SIGNUP_CAPTCHA") === "off", {
    hostnames: parseHostnames(Deno.env.get("TURNSTILE_HOSTNAMES")),
  }),

  async create(userId, req) {
    const { data, error } = await admin.rpc("create_operator_for_signup", {
      p_user_id: userId,
      p_name: req.name,
      p_languages: req.languages,
      p_timezone: req.timezone,
      p_referral_code: req.referralCode,
    });
    if (error) throw new DepError(error.message, error.code, error.hint ?? undefined);
    return data;
  },

  log(message, details) {
    // No names or emails in logs.
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleCreateOperator(req, deps, clientIp(req, Deno.env.get("SIGNUP_CLIENT_IP_HEADER"))));
