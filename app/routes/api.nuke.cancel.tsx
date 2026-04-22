/**
 * Cancel the currently-running nuke job.
 *
 * Flips the DB row to `cancelling` (the `runNuke` worker polls this and exits
 * gracefully on the next phase boundary, marking the run as `cancelled`) and
 * fires a best-effort cancel on any non-terminal Shopify bulk ops so the
 * delete work stops immediately instead of running to completion.
 */
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
import { cancelNukeRun, getCurrentNukeRun } from "../lib/cleanup.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  // Authorization only. `cancelNukeRun` fires a fire-and-forget
  // `cancelActiveBulkOps` that may run after this response has been sent,
  // so it needs the offline admin rather than the request's.
  const { session } = await authenticate.admin(request);
  const backgroundAdmin = await adminForBackgroundTask(session.shop);

  const current = await getCurrentNukeRun();
  if (!current) {
    return data({ error: "No nuke is currently running" }, { status: 404 });
  }

  try {
    await cancelNukeRun(backgroundAdmin, current.id);
    return data({ ok: true, runId: current.id });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return data({ error: msg }, { status: 500 });
  }
};
