/**
 * Kick off a store-wide delete-all-products job. Fire-and-forget.
 * Rejects if another nuke is already in progress.
 */
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
import { startNuke } from "../lib/cleanup.server";
import { getRunningBenchmark } from "../lib/benchmark-db.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  // Authorization only — don't use the request-scoped admin for background
  // work. Use the app's offline session via `adminForBackgroundTask`.
  const { session } = await authenticate.admin(request);
  const backgroundAdmin = await adminForBackgroundTask(session.shop);

  // A nuke cancels in-flight bulk ops and floods the sync mutation bucket
  // with deletes — running it next to a benchmark wrecks the benchmark.
  const activeBenchmark = await getRunningBenchmark();
  if (activeBenchmark) {
    return data(
      {
        error:
          `A benchmark is currently running. Wait for it to finish ` +
          `(or cancel it) before starting a store-wide delete.`,
      },
      { status: 409 },
    );
  }

  try {
    const runId = await startNuke(backgroundAdmin);
    return data({ ok: true, runId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return data({ error: msg }, { status: 409 });
  }
};
