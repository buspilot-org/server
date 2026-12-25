// delete-checklist-photos: deletes the files of checklist photos whose time
// is over (server#32).
//
// The database deletes a photo's row (after 90 days, or with its record or
// operator). Files can only be deleted through the Storage API, so this
// function deletes every file that has no row. The engine calls it once a day.
//
// POST without a body and without a session: a call does nothing but what is
// due anyway, takes no input and tells nothing, so it needs no secret.
//
// Responses (JSON):
//   200 { done: true }    nothing left to delete
//   200 { done: false }   there is more; call again
//   405 { error: "method_not_allowed" }
//   500 { error: "failed" }
//
// The handler takes its dependencies as arguments so it can be tested without
// a database (handler_test.ts); index.ts wires the real client.

export interface Deps {
  /** public.checklist_photos_to_delete with the service role. */
  due(limit: number): Promise<string[]>;
  /** Storage API: how many it deleted; one that is gone already is no error. */
  remove(paths: string[]): Promise<number>;
  log(message: string, details?: Record<string, unknown>): void;
}

export const BATCH = 100;
/** Keeps one call short; the rest follows with the next one. */
export const MAX_BATCHES = 10;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function handleDelete(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
  let deleted = 0;
  try {
    for (let i = 0; i < MAX_BATCHES; i++) {
      const paths = await deps.due(BATCH);
      if (paths.length > 0) {
        const removed = await deps.remove(paths);
        // Else the same files would be tried for ever, and look deleted.
        if (removed === 0) throw new Error("Storage deleted none of the files");
        deleted += removed;
      }
      if (paths.length < BATCH) {
        if (deleted > 0) deps.log("checklist photos deleted", { files: deleted });
        return json(200, { done: true });
      }
    }
    deps.log("checklist photos deleted, more to do", { files: deleted });
    return json(200, { done: false });
  } catch (err) {
    deps.log("delete-checklist-photos failed", {
      message: err instanceof Error ? err.message : String(err),
      files: deleted,
    });
    return json(500, { error: "failed" });
  }
}
