// Entry point of the delete-checklist-photos Edge Function: wires handler.ts
// to Supabase. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by the Edge
// runtime (locally and hosted); nothing else is needed.
import { createClient } from "@supabase/supabase-js";
import { type Deps, handleDelete } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const deps: Deps = {
  async due(limit) {
    const { data, error } = await admin.rpc("checklist_photos_to_delete", { p_limit: limit });
    if (error) throw new Error(error.message);
    return data as string[];
  },

  async remove(paths) {
    const { data, error } = await admin.storage.from("checklist-photos").remove(paths);
    if (error) throw new Error(error.message);
    return data.length;
  },

  log(message, details) {
    // Counts only, no file names.
    console.log(message, JSON.stringify(details ?? {}));
  },
};

Deno.serve((req) => handleDelete(req, deps));
