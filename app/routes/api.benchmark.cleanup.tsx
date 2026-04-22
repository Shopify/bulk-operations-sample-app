/**
 * Trigger cleanup for a single benchmark. Fire-and-forget \u2014 the background
 * job updates cleanup status on the Benchmark row, which the UI polls.
 */
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
import { runBenchmarkCleanup } from "../lib/cleanup.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  // Authorization only. Cleanup is a background bulk delete — use the
  // app's offline session, not the request's session.
  const { session } = await authenticate.admin(request);
  const backgroundAdmin = await adminForBackgroundTask(session.shop);

  const formData = await request.formData();
  const benchmarkId = formData.get("benchmarkId");
  if (typeof benchmarkId !== "string" || !benchmarkId) {
    return data({ error: "Missing benchmarkId" }, { status: 400 });
  }

  // Fire and forget. Errors are captured + persisted inside runBenchmarkCleanup.
  runBenchmarkCleanup(backgroundAdmin, benchmarkId).catch((err) => {
    console.error(`[api.benchmark.cleanup] ${benchmarkId}:`, err);
  });

  return data({ ok: true, benchmarkId });
};
