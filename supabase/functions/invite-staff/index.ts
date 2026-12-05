// Entry point of the invite-staff Edge Function: wires handler.ts to
// Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge
// runtime (locally and hosted); nothing else is needed.
import { createClient } from "@supabase/supabase-js";
import { DepError, type Deps, handleInvite } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const deps: Deps = {
  async getUserId(token) {
    const { data, error } = await admin.auth.getUser(token);
    if (error || !data.user || data.user.is_anonymous) return null;
    return data.user.id;
  },

  async addStaff(req, invitedBy, afterInvite) {
    const { data, error } = await admin.rpc("add_staff_by_email", {
      p_operator_id: req.operatorId,
      p_email: req.email,
      p_role: req.role,
      p_invited_by: invitedBy,
      p_display_name: req.displayName,
      p_after_invite: afterInvite,
    });
    if (error) throw new DepError(error.message, error.code);
    return data;
  },

  async operatorName(operatorId) {
    const { data, error } = await admin.from("operator").select("name").eq("id", operatorId).single();
    if (error) throw new DepError(error.message, error.code);
    const name = (data?.name ?? {}) as Record<string, unknown>;
    return {
      ja: typeof name.ja === "string" ? name.ja : undefined,
      en: typeof name.en === "string" ? name.en : undefined,
    };
  },

  async invite(email, data) {
    const { data: res, error } = await admin.auth.admin.inviteUserByEmail(email, { data });
    if (error) throw new DepError(error.message, error.code, error.status);
    return res.user.id;
  },

  async finishInvite(userId) {
    const { error } = await admin.auth.admin.updateUserById(userId, {
      email_confirm: true,
      user_metadata: { invited_to_ja: null, invited_to_en: null },
    });
    if (error) throw new DepError(error.message, error.code, error.status);
  },

  log(message, details) {
    // No emails or names in logs.
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleInvite(req, deps));
