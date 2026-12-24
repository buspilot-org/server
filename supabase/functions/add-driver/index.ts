// Entry point of the add-driver Edge Function: wires handler.ts to Supabase.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge runtime
// (locally and hosted); nothing else is needed.
import { createClient } from "@supabase/supabase-js";
import { DepError, type Deps, handleAddDriver } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const deps: Deps = {
  async getUserId(token) {
    const { data, error } = await admin.auth.getUser(token);
    if (error || !data.user || data.user.is_anonymous) return null;
    return data.user.id;
  },

  async mayAdd(req, by) {
    const { error } = await admin.rpc("may_add_card_only_driver", {
      p_operator_id: req.operatorId,
      p_by: by,
      p_display_name: req.displayName,
    });
    if (error) throw new DepError(error.message, error.code);
  },

  async createUser(email) {
    const { data, error } = await admin.auth.admin.createUser({ email, email_confirm: true });
    if (error || !data.user) throw new DepError(error?.message ?? "no user", error?.code, error?.status);
    return data.user.id;
  },

  async add(userId, req, by) {
    const { error } = await admin.rpc("add_card_only_driver", {
      p_operator_id: req.operatorId,
      p_user_id: userId,
      p_by: by,
      p_display_name: req.displayName,
    });
    if (error) throw new DepError(error.message, error.code);
  },

  async deleteUser(userId) {
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error) throw new DepError(error.message, error.code, error.status);
  },

  randomId() {
    return crypto.randomUUID();
  },

  log(message, details) {
    // No names or addresses in logs.
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleAddDriver(req, deps));
