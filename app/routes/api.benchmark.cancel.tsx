import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { getBenchmark } from "../lib/benchmark.server";
import { cancelBenchmark, getBenchmarkById } from "../lib/benchmark-db.server";
import { BULK_OPERATION_CANCEL } from "../lib/graphql/mutations";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const formData = await request.formData();
  const benchmarkId = formData.get("benchmarkId") as string;

  if (!benchmarkId) {
    return data({ error: "Missing benchmarkId" }, { status: 400 });
  }

  // Cancel in-memory state
  const benchmark = getBenchmark(benchmarkId);
  if (benchmark) {
    // Flip the cancelled flag first — sync workers, bulk poll loops, and
    // queue-fillers all poll this and bail at the next safe point. Flipping
    // it before the awaits below means in-flight loops start winding down
    // while we're still talking to Shopify.
    benchmark.cancelled = true;

    // Cancel any running bulk operations on Shopify
    for (const op of benchmark.bulk.operations) {
      if (op.operationId && !["COMPLETED", "FAILED", "CANCELED", "EXPIRED"].includes(op.status)) {
        try {
          await admin.graphql(BULK_OPERATION_CANCEL, { variables: { id: op.operationId } });
          op.status = "CANCELED";
          op.finishedAt = Date.now();
          op.error = "Canceled by user";
        } catch (err) {
          console.warn(`[cancel] Failed to cancel ${op.operationId}:`, err);
        }
      }
    }

    // Mark everything as done
    benchmark.sync.done = true;
    benchmark.sync.finishedAt = benchmark.sync.finishedAt || Date.now();
    benchmark.bulk.done = true;
    benchmark.bulk.finishedAt = Date.now();
    benchmark.bulk.status = "CANCELED";
    benchmark.bulk.error = "Canceled by user";
  }

  // Update DB — use `cancelBenchmark` (not `failBenchmark`) so the history
  // page can distinguish user cancellations from genuine failures.
  try {
    const dbBenchmark = await getBenchmarkById(benchmarkId);
    if (dbBenchmark && dbBenchmark.status === "running") {
      await cancelBenchmark(benchmarkId);
    }
  } catch (err) {
    console.warn("[cancel] Failed to update DB:", err);
  }

  return data({ success: true });
};
