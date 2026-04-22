/**
 * Trigger cleanup for a single benchmark. Fire-and-forget \u2014 the background
 * job updates cleanup status on the Benchmark row, which the UI polls.
 */
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { runBenchmarkCleanup } from "../lib/cleanup.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const formData = await request.formData();
  const benchmarkId = formData.get("benchmarkId");
  if (typeof benchmarkId !== "string" || !benchmarkId) {
    return data({ error: "Missing benchmarkId" }, { status: 400 });
  }

  // Fire and forget. Errors are captured + persisted inside runBenchmarkCleanup.
  runBenchmarkCleanup(admin, benchmarkId).catch((err) => {
    console.error(`[api.benchmark.cleanup] ${benchmarkId}:`, err);
  });

  return data({ ok: true, benchmarkId });
};
