// Entry point of the invite-staff Edge Function: wires handler.ts to
// Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge
// runtime (locally and hosted).
//
// The notice to existing accounts (office#156) goes out over SMTP only when
// SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and MAIL_FROM are set (Edge
// Function secrets, shared with other functions of the project); OFFICE_URL,
// if set, is the Office address in it. Without them nobody is told
// (../_shared/smtp.ts).
import { createClient } from "@supabase/supabase-js";
import { DepError, type Deps, handleInvite } from "./handler.ts";
import { addedNotice } from "./notice.ts";
import { smtpMailer } from "../_shared/smtp.ts";

// The Edge runtime's global: keeps a promise running after the answer.
declare const EdgeRuntime: { waitUntil(work: Promise<unknown>): void };

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const officeUrl = Deno.env.get("OFFICE_URL") || null;
const mailer = await smtpMailer(Deno.env, { connection: 5000, greeting: 5000, socket: 8000 });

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

  notifyAdded: mailer
    ? async (email, role, operatorName) => {
      const notice = addedNotice(email, role, operatorName, officeUrl);
      await mailer.send({ to: email, subject: notice.subject, text: notice.text });
    }
    : undefined,

  background(work) {
    EdgeRuntime.waitUntil(work);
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
