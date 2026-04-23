/**
 * One-time backfill: query Shopify for actual createdAt/completedAt timestamps
 * on all bulk operations in completed benchmarks and update the DB.
 */
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { listBenchmarksFull } from "../lib/benchmark-db.server";
import { BULK_OPERATIONS_POLL } from "../lib/graphql/mutations";
import prisma from "../db.server";

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELED", "EXPIRED"]);

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const benchmarks = await listBenchmarksFull();
  const results: string[] = [];

  for (const benchmark of benchmarks) {
    if (benchmark.status === "running") continue;

    const operations = JSON.parse(benchmark.bulkOperations || "[]");
    const opsWithIds = operations.filter((op: any) => op.operationId);

    if (opsWithIds.length === 0) {
      results.push(`${benchmark.id}: no operation IDs, skipped`);
      continue;
    }

    // Query Shopify for all operations in this benchmark
    const ids = opsWithIds.map((op: any) =>
      op.operationId.replace("gid://shopify/BulkOperation/", ""),
    );
    const idsQuery = ids.map((id: string) => `id:${id}`).join(" OR ");

    try {
      const resp = await admin.graphql(BULK_OPERATIONS_POLL, { variables: { ids: idsQuery } });
      const json: any = await resp.json();
      const nodes: any[] = json?.data?.bulkOperations?.nodes ?? [];

      const nodeMap = new Map<string, any>();
      for (const node of nodes) {
        if (node?.id) nodeMap.set(node.id, node);
      }

      let updated = false;
      for (const op of operations) {
        if (!op.operationId) continue;
        const shopifyOp = nodeMap.get(op.operationId);
        if (shopifyOp) {
          if (shopifyOp.createdAt) op.shopifyCreatedAt = shopifyOp.createdAt;
          if (shopifyOp.completedAt) op.shopifyCompletedAt = shopifyOp.completedAt;
          updated = true;
        }
      }

      if (!updated) {
        results.push(`${benchmark.id}: no Shopify data found for ${ids.length} ops`);
        continue;
      }

      // Compute correct bulk duration from Shopify timestamps
      const createdTimes = operations
        .map((op: any) => op.shopifyCreatedAt ? new Date(op.shopifyCreatedAt).getTime() : 0)
        .filter((t: number) => t > 0);
      const completedTimes = operations
        .map((op: any) => op.shopifyCompletedAt ? new Date(op.shopifyCompletedAt).getTime() : 0)
        .filter((t: number) => t > 0);

      let bulkDuration = benchmark.bulkDuration;
      if (createdTimes.length > 0 && completedTimes.length > 0) {
        const earliest = Math.min(...createdTimes);
        const latest = Math.max(...completedTimes);
        bulkDuration = latest - earliest;
      }

      // Recompute winner/speedup with corrected duration
      const syncDuration = benchmark.syncDuration;
      const winner =
        syncDuration > 0 && bulkDuration > 0
          ? syncDuration <= bulkDuration ? "sync" : "bulk"
          : "unknown";
      const speedup =
        syncDuration > 0 && bulkDuration > 0
          ? winner === "bulk"
            ? syncDuration / bulkDuration
            : bulkDuration / syncDuration
          : 0;

      await prisma.benchmark.update({
        where: { id: benchmark.id },
        data: {
          bulkOperations: JSON.stringify(operations),
          bulkDuration,
          winner,
          speedup: Math.round(speedup * 100) / 100,
        },
      });

      results.push(
        `${benchmark.id}: updated bulkDuration ${benchmark.bulkDuration}ms → ${bulkDuration}ms, ` +
        `winner: ${winner}, speedup: ${(Math.round(speedup * 100) / 100).toFixed(1)}x ` +
        `(${nodes.length} ops from Shopify)`,
      );
    } catch (error: any) {
      results.push(`${benchmark.id}: error — ${error.message}`);
    }
  }

  console.log("[backfill]", results.join("\n"));
  return data({ success: true, results });
};
