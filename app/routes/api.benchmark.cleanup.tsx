/**
 * Trigger cleanup for a single benchmark. Fire-and-forget \u2014 the background
 * job updates cleanup status on the Benchmark row, which the UI polls.
 */
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate, resilientAdminForShop } from "../shopify.server";
import { runBenchmarkCleanup } from "../lib/cleanup.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  // Per-benchmark cleanup runs as a background bulk delete, which can take
  // a while on large runs; wrap so we survive an offline-token rotation.
  const resilientAdmin = resilientAdminForShop(session.shop, admin);

  const formData = await request.formData();
  const benchmarkId = formData.get("benchmarkId");
  if (typeof benchmarkId !== "string" || !benchmarkId) {
    return data({ error: "Missing benchmarkId" }, { status: 400 });
  }

  // Fire and forget. Errors are captured + persisted inside runBenchmarkCleanup.
  runBenchmarkCleanup(resilientAdmin, benchmarkId).catch((err) => {
    console.error(`[api.benchmark.cleanup] ${benchmarkId}:`, err);
  });

  return data({ ok: true, benchmarkId });
};
