import type { LoaderFunctionArgs, ActionFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, Form, useNavigation, Link } from "react-router";
import { data } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { listBenchmarks, deleteBenchmark, failBenchmark } from "../lib/benchmark-db.server";
import { getBenchmark } from "../lib/benchmark.server";
import { BULK_OPERATION_CANCEL } from "../lib/graphql/mutations";
import { formatDuration } from "../components/BenchmarkResults";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  const benchmarks = await listBenchmarks();
  return data({ benchmarks });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const action = formData.get("_action");

  if (action === "backfill") {
    // Trigger backfill via the backfill API
    // We handle it inline here using the same admin client
    const allBenchmarks = await listBenchmarks();
    for (const bm of allBenchmarks) {
      if (bm.status === "running") continue;
      const operations = JSON.parse(bm.bulkOperations || "[]");
      const opsWithIds = operations.filter((op: any) => op.operationId);
      if (opsWithIds.length === 0) continue;

      const ids = opsWithIds.map((op: any) => op.operationId.replace("gid://shopify/BulkOperation/", ""));
      const idsQuery = ids.map((id: string) => `id:${id}`).join(" OR ");
      try {
        const { BULK_OPERATIONS_POLL } = await import("../lib/graphql/mutations");
        const resp = await admin.graphql(BULK_OPERATIONS_POLL, { variables: { ids: idsQuery } });
        const json: any = await resp.json();
        const nodes: any[] = json?.data?.bulkOperations?.nodes ?? [];
        const nodeMap = new Map<string, any>();
        for (const node of nodes) { if (node?.id) nodeMap.set(node.id, node); }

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
        if (!updated) continue;

        const createdTimes = operations.map((op: any) => op.shopifyCreatedAt ? new Date(op.shopifyCreatedAt).getTime() : 0).filter((t: number) => t > 0);
        const completedTimes = operations.map((op: any) => op.shopifyCompletedAt ? new Date(op.shopifyCompletedAt).getTime() : 0).filter((t: number) => t > 0);
        let bulkDuration = bm.bulkDuration;
        if (createdTimes.length > 0 && completedTimes.length > 0) {
          bulkDuration = Math.max(...completedTimes) - Math.min(...createdTimes);
        }
        const syncDuration = bm.syncDuration;
        const winner = syncDuration > 0 && bulkDuration > 0 ? (syncDuration <= bulkDuration ? "sync" : "bulk") : "unknown";
        const speedup = syncDuration > 0 && bulkDuration > 0 ? (winner === "bulk" ? syncDuration / bulkDuration : bulkDuration / syncDuration) : 0;

        // Rebuild timeline from Shopify timestamps
        // We know: sync finished at syncDuration ms, each bulk op finished at its completedAt
        const benchmarkStartMs = createdTimes.length > 0 ? Math.min(...createdTimes) : 0;
        const timeline: any[] = [];

        // Start point
        timeline.push({
          timestamp: 0,
          syncCompleted: 0,
          bulkCompleted: 0,
          bulkOps: operations.map(() => 0),
        });

        // Sync completion point
        if (syncDuration > 0) {
          timeline.push({
            timestamp: syncDuration,
            syncCompleted: bm.syncTotal,
            bulkCompleted: 0, // placeholder — will be filled
            bulkOps: operations.map(() => 0),
          });
        }

        // Each bulk op completion — sorted by completedAt
        const sortedOps = [...operations]
          .filter((op: any) => op.shopifyCompletedAt)
          .sort((a: any, b: any) => new Date(a.shopifyCompletedAt).getTime() - new Date(b.shopifyCompletedAt).getTime());

        let runningBulkTotal = 0;
        for (const op of sortedOps) {
          runningBulkTotal += op.completed;
          const opFinishedMs = new Date(op.shopifyCompletedAt).getTime() - benchmarkStartMs;
          const bulkOps = operations.map((o: any) => {
            if (o.shopifyCompletedAt && new Date(o.shopifyCompletedAt).getTime() <= new Date(op.shopifyCompletedAt).getTime()) {
              return o.completed;
            }
            return 0;
          });
          timeline.push({
            timestamp: opFinishedMs,
            syncCompleted: bm.syncTotal,
            bulkCompleted: runningBulkTotal,
            bulkOps,
          });
        }

        const prisma = (await import("../db.server")).default;
        await prisma.benchmark.update({
          where: { id: bm.id },
          data: {
            bulkOperations: JSON.stringify(operations),
            bulkDuration,
            winner,
            speedup: Math.round(speedup * 100) / 100,
            timeline: JSON.stringify(timeline),
          },
        });
      } catch (err) {
        console.error(`[backfill] ${bm.id}:`, err);
      }
    }
    return data({ ok: true });
  }

  const benchmarkId = formData.get("benchmarkId");
  if (typeof benchmarkId !== "string") {
    return data({ error: "Missing benchmarkId" }, { status: 400 });
  }

  if (action === "delete") {
    await deleteBenchmark(benchmarkId);
  } else if (action === "cancel") {
    // Cancel in-memory state + Shopify bulk ops
    const benchmark = getBenchmark(benchmarkId);
    if (benchmark) {
      for (const op of benchmark.bulk.operations) {
        if (op.operationId && !["COMPLETED", "FAILED", "CANCELED", "EXPIRED"].includes(op.status)) {
          try {
            await admin.graphql(BULK_OPERATION_CANCEL, { variables: { id: op.operationId } });
            op.status = "CANCELED";
            op.finishedAt = Date.now();
            op.error = "Canceled by user";
          } catch { /* best effort */ }
        }
      }
      benchmark.sync.done = true;
      benchmark.sync.finishedAt = benchmark.sync.finishedAt || Date.now();
      benchmark.bulk.done = true;
      benchmark.bulk.finishedAt = Date.now();
      benchmark.bulk.status = "CANCELED";
      benchmark.bulk.error = "Canceled by user";
    }
    await failBenchmark(benchmarkId, "Canceled by user");
  }

  return data({ ok: true });
};

function formatDate(date: string | Date): string {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

export default function BenchmarksPage() {
  const { benchmarks } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const isDeleting = navigation.state === "submitting";

  if (benchmarks.length === 0) {
    return (
      <s-page heading="Benchmark History">
        <s-section>
          <s-empty-state
            heading="No benchmarks yet"
            body="Run your first benchmark to compare Sync API vs Bulk Operations performance."
          >
            <s-button href="/app" variant="primary">
              Run a Benchmark
            </s-button>
          </s-empty-state>
        </s-section>
      </s-page>
    );
  }

  return (
    <s-page heading="Benchmark History">
      <s-section>
        <s-table variant="auto">
          <s-table-header-row>
            <s-table-header list-slot="primary">Date</s-table-header>
            <s-table-header list-slot="labeled">Status</s-table-header>
            <s-table-header list-slot="labeled">Products</s-table-header>
            <s-table-header list-slot="labeled">Variants</s-table-header>
            <s-table-header list-slot="labeled">Winner</s-table-header>
            <s-table-header list-slot="labeled">Speedup</s-table-header>
            <s-table-header list-slot="labeled">Sync Time</s-table-header>
            <s-table-header list-slot="labeled">Bulk Time</s-table-header>
            <s-table-header>Actions</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {benchmarks.map((b) => (
              <s-table-row key={b.id}>
                <s-table-cell>
                  <s-link href={b.status === "running" ? "/app" : `/app/benchmarks/${b.id}`}>
                    {formatDate(b.createdAt)}
                  </s-link>
                </s-table-cell>
                <s-table-cell>
                  <s-badge tone={b.status === "completed" ? "success" : b.status === "running" ? "info" : "critical" as any}>
                    {b.status}
                  </s-badge>
                </s-table-cell>
                <s-table-cell>{b.productCount}</s-table-cell>
                <s-table-cell>{b.variantsPerProduct}</s-table-cell>
                <s-table-cell>
                  {b.status === "completed"
                    ? b.winner === "bulk" ? "Bulk Operations" : b.winner === "sync" ? "Sync API" : "—"
                    : "—"}
                </s-table-cell>
                <s-table-cell>{b.status === "completed" ? `${b.speedup.toFixed(1)}x` : "—"}</s-table-cell>
                <s-table-cell>{b.status === "completed" ? formatDuration(b.syncDuration) : "—"}</s-table-cell>
                <s-table-cell>{b.status === "completed" ? formatDuration(b.bulkDuration) : "—"}</s-table-cell>
                <s-table-cell>
                  {b.status === "running" ? (
                    <Form method="post">
                      <input type="hidden" name="_action" value="cancel" />
                      <input type="hidden" name="benchmarkId" value={b.id} />
                      <s-button
                        variant="tertiary"
                        tone="critical"
                        type="submit"
                        disabled={isDeleting || undefined}
                      >
                        Cancel
                      </s-button>
                    </Form>
                  ) : (
                    <Form method="post">
                      <input type="hidden" name="_action" value="delete" />
                      <input type="hidden" name="benchmarkId" value={b.id} />
                      <s-button
                        variant="tertiary"
                        tone="critical"
                        type="submit"
                        disabled={isDeleting || undefined}
                      >
                        Delete
                      </s-button>
                    </Form>
                  )}
                </s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-section>

      <s-section>
        <Form method="post">
          <input type="hidden" name="_action" value="backfill" />
          <s-button variant="tertiary" type="submit" disabled={isDeleting || undefined}>
            Backfill Shopify Timestamps
          </s-button>
        </Form>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
