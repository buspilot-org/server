// Entry point of the staff-card Edge Function: wires handler.ts to Supabase.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge runtime
// (locally and hosted). The notice to the driver goes out only when the SMTP_*
// and MAIL_FROM secrets are set (../_shared/smtp.ts); without them nobody is
// told by email.
import { createClient } from "@supabase/supabase-js";
import { DepError, type Deps, handleStaffCard } from "./handler.ts";
import { cardNotice } from "./notice.ts";
import { smtpMailer } from "../_shared/smtp.ts";

// The Edge runtime's global: keeps a promise running after the answer.
declare const EdgeRuntime: { waitUntil(work: Promise<unknown>): void };

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const mailer = await smtpMailer(Deno.env, { connection: 5000, greeting: 5000, socket: 8000 });

const deps: Deps = {
  async getUserId(token) {
    const { data, error } = await admin.auth.getUser(token);
    if (error || !data.user || data.user.is_anonymous) return null;
    return data.user.id;
  },

  async make(req, by) {
    const fn = req.action === "make_card" ? "make_staff_card" : "make_staff_card_start_code";
    const { data, error } = await admin.rpc(fn, { p_operator_id: req.operatorId, p_user_id: req.userId, p_by: by });
    if (error) throw new DepError(error.message, error.code);
    return data;
  },

  notify: mailer
    ? async (action, email, data) => {
      const notice = cardNotice(action, email, data);
      await mailer.send({ to: email, subject: notice.subject, text: notice.text });
    }
    : undefined,

  background(work) {
    EdgeRuntime.waitUntil(work);
  },

  log(message, details) {
    // No secrets, codes, addresses or names in logs.
    console.error(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleStaffCard(req, deps));
