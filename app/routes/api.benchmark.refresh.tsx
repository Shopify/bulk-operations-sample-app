/**
 * Manual refresh: re-polls all bulk operations for a benchmark directly
 * from Shopify's API and updates in-memory state. Use when the background
 * poll loop seems stuck.
 */
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { getBenchmark } from "../lib/benchmark.server";
import { completeBenchmark } from "../lib/benchmark-db.server";
import { BULK_OPERATIONS_POLL } from "../lib/graphql/mutations";

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELED", "EXPIRED"]);

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const formData = await request.formData();
  const benchmarkId = formData.get("benchmarkId") as string;

  if (!benchmarkId) {
    return data({ error: "Missing benchmarkId" }, { status: 400 });
  }

  const benchmark = getBenchmark(benchmarkId);
  if (!benchmark) {
    return data({ error: "Benchmark not found in memory" }, { status: 404 });
  }

  const opsWithIds = benchmark.bulk.operations.filter((op) => op.operationId);
  if (opsWithIds.length === 0) {
    return data({ error: "No bulk operation IDs to check" }, { status: 400 });
  }

  // Query all operations in one shot
  const ids = opsWithIds.map((op) => op.operationId!.replace("gid://shopify/BulkOperation/", ""));
  const idsQuery = ids.map((id) => `id:${id}`).join(" OR ");

  try {
    const resp = await admin.graphql(BULK_OPERATIONS_POLL, { variables: { ids: idsQuery } });
    const json: any = await resp.json();
    const nodes: any[] = json?.data?.bulkOperations?.nodes ?? [];

    const nodeMap = new Map<string, any>();
    for (const node of nodes) {
      if (node?.id) nodeMap.set(node.id, node);
    }

    const updates: string[] = [];

    for (const subOp of opsWithIds) {
      const op = nodeMap.get(subOp.operationId!);
      if (!op) {
        updates.push(`#${subOp.index + 1}: not found in API response`);
        continue;
      }

      const oldStatus = subOp.status;
      const rootCount = parseInt(op.rootObjectCount || "0", 10);
      subOp.status = op.status;
      subOp.completed = Math.min(rootCount, subOp.total);
      if (op.createdAt) subOp.shopifyCreatedAt = op.createdAt;
      if (op.completedAt) subOp.shopifyCompletedAt = op.completedAt;

      if (TERMINAL_STATUSES.has(op.status)) {
        subOp.finishedAt = subOp.finishedAt || Date.now();
        if (op.status === "COMPLETED") {
          subOp.completed = subOp.total;
        } else {
          subOp.error = `${op.status}${op.errorCode ? ` (${op.errorCode})` : ""}`;
        }
      }

      updates.push(`#${subOp.index + 1}: ${oldStatus} → ${op.status} (${subOp.completed}/${subOp.total})`);
    }

    // Recalculate aggregates
    benchmark.bulk.completed = benchmark.bulk.operations.reduce((sum, op) => sum + op.completed, 0);
    const allTerminal = benchmark.bulk.operations.every((op) => TERMINAL_STATUSES.has(op.status));
    const allCompleted = benchmark.bulk.operations.every((op) => op.status === "COMPLETED");

    if (allTerminal) {
      benchmark.bulk.done = true;
      benchmark.bulk.finishedAt = benchmark.bulk.finishedAt || Date.now();
      benchmark.bulk.status = allCompleted ? "COMPLETED" : "COMPLETED_WITH_ERRORS";

      // If both sync and bulk are done, save to DB
      if (benchmark.sync.done && !benchmark.saved) {
        await completeBenchmark(benchmark);
        benchmark.saved = true;
        updates.push("Benchmark saved to DB");
      }
    }

    console.log(`[refresh] ${updates.join(", ")}`);
    return data({
      success: true,
      updates,
      bulkCompleted: benchmark.bulk.completed,
      bulkTotal: benchmark.bulk.total,
      allDone: allTerminal,
      nodesReturned: nodes.length,
      idsQueried: ids.length,
      rawQuery: idsQuery,
    });
  } catch (error: any) {
    console.error("[refresh] Failed:", error);
    return data({ error: error.message || "Failed to refresh" }, { status: 500 });
  }
};
