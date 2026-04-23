import { useEffect, useState } from "react";
import type { LoaderFunctionArgs, ActionFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, Form, useNavigation, useRevalidator } from "react-router";
import { data } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
import { runBootSweep } from "../lib/benchmark.server";
import { listBenchmarks, listBenchmarksFull, deleteBenchmark, failBenchmark, getBenchmarkById } from "../lib/benchmark-db.server";
import { getBenchmark } from "../lib/benchmark.server";
import { runBenchmarkCleanup, getCurrentNukeRun, listNukeRuns } from "../lib/cleanup.server";
import { BULK_OPERATION_CANCEL } from "../lib/graphql/mutations";
import { formatDuration } from "../components/BenchmarkResults";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  // Clear stale `running` rows left over from a previous process before
  // we render the history table — otherwise an orphaned row would show
  // up with a green "running" badge until someone happened to poll it.
  await runBootSweep();
  const [benchmarks, currentNuke, recentNukes] = await Promise.all([
    listBenchmarks(),
    getCurrentNukeRun(),
    listNukeRuns(5),
  ]);
  return data({ benchmarks, currentNuke, recentNukes });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const action = formData.get("_action");

  if (action === "backfill") {
    // Trigger backfill via the backfill API
    // We handle it inline here using the same admin client
    const allBenchmarks = await listBenchmarksFull();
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
  } else if (action === "cleanup") {
    // Guard: query benchmarks don't write any products, so there's nothing
    // to clean up. Return 400 rather than silently no-op so the UI bug that
    // exposed this button gets flagged.
    const bm = await getBenchmarkById(benchmarkId);
    if (!bm) {
      return data({ error: "Benchmark not found" }, { status: 404 });
    }
    if (bm.type === "queries") {
      return data(
        { error: "Query benchmarks don't create products — nothing to clean up." },
        { status: 400 },
      );
    }
    // Fire-and-forget — cleanup runs as a background bulk operation,
    // status is persisted to the Benchmark row. Use the app's offline
    // session rather than the request-scoped admin, so the cleanup
    // keeps working if the user closes the tab or their session token
    // rotates.
    const backgroundAdmin = await adminForBackgroundTask(session.shop);
    runBenchmarkCleanup(backgroundAdmin, benchmarkId).catch((err) => {
      console.error(`[app.benchmarks] cleanup ${benchmarkId}:`, err);
    });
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

function CleanupBadge({ status }: { status: string }) {
  const tone =
    status === "completed" ? "success" :
    status === "failed" ? "critical" :
    status === "running" || status === "pending" ? "info" :
    "neutral";
  const label =
    status === "none" ? "—" :
    status === "pending" ? "Queued" :
    status === "running" ? "Deleting…" :
    status === "completed" ? "Deleted" :
    status === "failed" ? "Failed" :
    status;
  return <s-badge tone={tone as any}>{label}</s-badge>;
}

/**
 * Step-aware progress indicator for the nuke job.
 *
 * We deliberately use a DIY CSS spinner here instead of `<s-spinner>`:
 * the Polaris web-component spinner occasionally stops animating when its
 * host element re-renders on each poll tick, which makes the job look
 * stuck even though the backend is working fine.
 */
function NukeProgress({ currentNuke }: { currentNuke: any }) {
  // Tick once a second so the elapsed label keeps moving — gives the user
  // a second signal (besides the spinner) that things are alive.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const startedAt = currentNuke?.createdAt
    ? new Date(currentNuke.createdAt).getTime()
    : now;
  const elapsedMs = Math.max(0, now - startedAt);

  const status: string = currentNuke?.status ?? "pending";
  const productCount: number = currentNuke?.productCount ?? 0;
  const deletedCount: number = currentNuke?.deletedCount ?? 0;
  const percent =
    status === "deleting" && productCount > 0
      ? Math.min(100, Math.round((deletedCount / productCount) * 100))
      : null;

  const { stepLabel, detail } = (() => {
    switch (status) {
      case "pending":
        return { stepLabel: "Preparing…", detail: "Cancelling any in-flight bulk operations" };
      case "querying":
        return {
          stepLabel: "Step 1 of 2 — Finding products to delete",
          detail: "Running a bulk query against the store…",
        };
      case "deleting": {
        const progress =
          productCount > 0
            ? `Deleted ${deletedCount.toLocaleString()} of ${productCount.toLocaleString()}` +
              (percent !== null ? ` (${percent}%)` : "")
            : "Bulk delete in progress…";
        return {
          stepLabel: "Step 2 of 2 — Deleting products",
          detail: progress,
        };
      }
      case "cancelling": {
        const progressSoFar =
          deletedCount > 0
            ? `${deletedCount.toLocaleString()} products deleted before cancel`
            : "Waiting for Shopify to acknowledge the cancel…";
        return {
          stepLabel: "Cancelling…",
          detail: progressSoFar,
        };
      }
      default:
        return { stepLabel: `Nuke in progress — ${status}`, detail: undefined };
    }
  })();

  return (
    <>
      {/* Inline keyframes — scoped to this component so we don't depend on
          the web-components runtime being healthy. */}
      <style>{`
        @keyframes nuke-spinner-rotate { to { transform: rotate(360deg); } }
        .nuke-spinner {
          width: 20px;
          height: 20px;
          border: 2px solid rgba(0, 0, 0, 0.15);
          border-top-color: rgb(46, 46, 46);
          border-radius: 50%;
          animation: nuke-spinner-rotate 0.8s linear infinite;
          flex-shrink: 0;
        }
      `}</style>
      <s-stack direction="inline" gap="base" align-items="center">
        <div
          className="nuke-spinner"
          role="progressbar"
          aria-label="Nuke in progress"
        />
        <div style={{ flex: 1, minWidth: 0 }}>
        <s-stack direction="block" gap="small-100">
          <s-text type="strong">{stepLabel}</s-text>
          {detail && <s-text color="subdued">{detail}</s-text>}
          {percent !== null && (
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              style={{
                height: 6,
                width: "100%",
                background: "rgba(0, 0, 0, 0.08)",
                borderRadius: 3,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${percent}%`,
                  background: "rgb(46, 46, 46)",
                  transition: "width 0.3s ease-out",
                }}
              />
            </div>
          )}
          <s-text color="subdued">Elapsed: {formatDuration(elapsedMs)}</s-text>
        </s-stack>
        </div>
      </s-stack>
    </>
  );
}

function NukeSection({
  currentNuke,
  recentNukes,
}: {
  currentNuke: any;
  recentNukes: any[];
}) {
  const revalidator = useRevalidator();
  const [isStarting, setIsStarting] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isActive =
    currentNuke &&
    ["pending", "querying", "deleting", "cancelling"].includes(currentNuke.status);
  const isCancellingServer = currentNuke?.status === "cancelling";

  // Poll the nuke status while active.
  useEffect(() => {
    if (!isActive) return;
    const interval = setInterval(() => revalidator.revalidate(), 3000);
    return () => clearInterval(interval);
  }, [isActive, revalidator]);

  const handleNuke = async () => {
    setIsStarting(true);
    setErrorMsg(null);
    try {
      const resp = await fetch("/api/nuke/start", { method: "POST" });
      const json = await resp.json();
      if (!resp.ok || json.error) {
        setErrorMsg(json.error || `Nuke failed (${resp.status})`);
        return;
      }
      setConfirmOpen(false);
      revalidator.revalidate();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStarting(false);
    }
  };

  const handleCancel = async () => {
    setIsCancelling(true);
    setErrorMsg(null);
    try {
      const resp = await fetch("/api/nuke/cancel", { method: "POST" });
      const json = await resp.json();
      if (!resp.ok || json.error) {
        setErrorMsg(json.error || `Cancel failed (${resp.status})`);
        return;
      }
      revalidator.revalidate();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsCancelling(false);
    }
  };

  return (
    <s-section heading="Danger zone">
      <s-stack direction="block" gap="base">
        <s-paragraph>
          <s-text type="strong">Delete every product in this store.</s-text>{" "}
          This runs a bulk query to list all products, then a bulk
          <s-text type="strong"> productDelete</s-text>. Runs in the background
          — you can close this page.
        </s-paragraph>

        {errorMsg && (
          <s-banner tone="critical" heading="Nuke error" dismissible>
            {errorMsg}
          </s-banner>
        )}

        {isActive ? (
          <s-box padding="base" background="subdued" border-radius="base">
            <s-stack direction="block" gap="base">
              <NukeProgress currentNuke={currentNuke} />
              <div>
                <s-button
                  variant="secondary"
                  tone="critical"
                  onClick={handleCancel}
                  {...(isCancelling || isCancellingServer ? { loading: true } : {})}
                  {...(isCancellingServer ? { disabled: true } : {})}
                >
                  {isCancellingServer ? "Cancelling…" : "Cancel"}
                </s-button>
              </div>
            </s-stack>
          </s-box>
        ) : confirmOpen ? (
          <s-box padding="base" background="subdued" border-radius="base">
            <s-stack direction="block" gap="base">
              <s-text type="strong">
                Are you sure? This will delete every product in the store.
              </s-text>
              <s-stack direction="inline" gap="base">
                <s-button
                  variant="primary"
                  tone="critical"
                  onClick={handleNuke}
                  {...(isStarting ? { loading: true } : {})}
                >
                  Yes, delete all products
                </s-button>
                <s-button variant="tertiary" onClick={() => setConfirmOpen(false)}>
                  Cancel
                </s-button>
              </s-stack>
            </s-stack>
          </s-box>
        ) : (
          <div>
            <s-button
              variant="primary"
              tone="critical"
              onClick={() => setConfirmOpen(true)}
            >
              Delete all products
            </s-button>
          </div>
        )}

        {recentNukes.length > 0 && (
          <s-stack direction="block" gap="small-200">
            <s-text type="strong">Recent nuke runs</s-text>
            <s-table variant="auto">
              <s-table-header-row>
                <s-table-header list-slot="primary">Started</s-table-header>
                <s-table-header list-slot="labeled">Status</s-table-header>
                <s-table-header list-slot="labeled">Found</s-table-header>
                <s-table-header list-slot="labeled">Deleted</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {recentNukes.map((n) => (
                  <s-table-row key={n.id}>
                    <s-table-cell>{formatDate(n.createdAt)}</s-table-cell>
                    <s-table-cell>
                      <s-badge
                        tone={(
                          n.status === "completed"
                            ? "success"
                            : n.status === "failed"
                              ? "critical"
                              : n.status === "cancelled"
                                ? "neutral"
                                : "info"
                        ) as any}
                      >
                        {n.status === "cancelled" ? "Canceled" : n.status}
                      </s-badge>
                    </s-table-cell>
                    <s-table-cell>{n.productCount.toLocaleString()}</s-table-cell>
                    <s-table-cell>{n.deletedCount.toLocaleString()}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
}

export default function BenchmarksPage() {
  const { benchmarks, currentNuke, recentNukes } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const isDeleting = navigation.state === "submitting";

  // Revalidate every 3s while any benchmark has an active cleanup so the
  // badges update without the user refreshing.
  const hasActiveCleanup = benchmarks.some(
    (b) => b.cleanupStatus === "pending" || b.cleanupStatus === "running",
  );
  useEffect(() => {
    if (!hasActiveCleanup) return;
    const interval = setInterval(() => revalidator.revalidate(), 3000);
    return () => clearInterval(interval);
  }, [hasActiveCleanup, revalidator]);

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
        <NukeSection currentNuke={currentNuke} recentNukes={recentNukes} />
      </s-page>
    );
  }

  return (
    <s-page heading="Benchmark History">
      <s-section>
        <s-paragraph>
          Every benchmark run is saved here. The{" "}
          <s-text type="strong">Test data</s-text> column tracks whether the
          products created by a <s-text type="strong">mutation</s-text> run
          have been cleaned up (query runs don't write data, so there's
          nothing to clean). Use <s-text type="strong">Clean up</s-text> to
          bulk-delete the products a run created, or{" "}
          <s-text type="strong">Delete</s-text> to remove the history row
          itself.
        </s-paragraph>
        <s-table variant="auto">
          <s-table-header-row>
            <s-table-header list-slot="primary">Date</s-table-header>
            <s-table-header list-slot="labeled">Kind</s-table-header>
            <s-table-header list-slot="labeled">Status</s-table-header>
            <s-table-header list-slot="labeled">Products</s-table-header>
            <s-table-header list-slot="labeled">Variants</s-table-header>
            <s-table-header list-slot="labeled">Winner</s-table-header>
            <s-table-header list-slot="labeled">Speedup</s-table-header>
            <s-table-header list-slot="labeled">Sync Time</s-table-header>
            <s-table-header list-slot="labeled">Bulk Time</s-table-header>
            <s-table-header list-slot="labeled">Test data</s-table-header>
            <s-table-header>Actions</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {benchmarks.map((b) => {
              const isQuery = b.type === "queries";
              const runningHref = isQuery
                ? "/app/run?type=queries"
                : "/app/run?type=mutations";
              return (
              <s-table-row key={b.id}>
                <s-table-cell>
                  <s-link href={b.status === "running" ? runningHref : `/app/benchmarks/${b.id}`}>
                    {formatDate(b.createdAt)}
                  </s-link>
                </s-table-cell>
                <s-table-cell>
                  <s-badge tone={(isQuery ? "success" : "info") as any}>
                    {isQuery ? "Query" : "Mutation"}
                  </s-badge>
                </s-table-cell>
                <s-table-cell>
                  <s-badge
                    tone={(
                      b.status === "completed"
                        ? "success"
                        : b.status === "running"
                          ? "info"
                          : b.status === "cancelled"
                            ? "neutral"
                            : "critical"
                    ) as any}
                  >
                    {b.status === "cancelled" ? "Canceled" : b.status}
                  </s-badge>
                </s-table-cell>
                <s-table-cell>{b.productCount}</s-table-cell>
                <s-table-cell>{isQuery ? "—" : b.variantsPerProduct}</s-table-cell>
                <s-table-cell>
                  {b.status === "completed"
                    ? b.winner === "bulk" ? "Bulk Operations" : b.winner === "sync" ? "Sync API" : "—"
                    : "—"}
                </s-table-cell>
                <s-table-cell>{b.status === "completed" ? `${b.speedup.toFixed(1)}x` : "—"}</s-table-cell>
                <s-table-cell>{b.status === "completed" ? formatDuration(b.syncDuration) : "—"}</s-table-cell>
                <s-table-cell>{b.status === "completed" ? formatDuration(b.bulkDuration) : "—"}</s-table-cell>
                <s-table-cell>
                  {isQuery ? (
                    <s-text color="subdued">No data written</s-text>
                  ) : (
                    <s-stack direction="block" gap="small-100">
                      <CleanupBadge status={b.cleanupStatus} />
                      {b.cleanupStatus === "completed" && b.cleanupDeletedCount > 0 && (
                        <s-text color="subdued">
                          {b.cleanupDeletedCount.toLocaleString()} deleted
                        </s-text>
                      )}
                      {b.cleanupStatus === "failed" && b.cleanupError && (
                        <s-text color="subdued">{b.cleanupError.slice(0, 60)}</s-text>
                      )}
                    </s-stack>
                  )}
                </s-table-cell>
                <s-table-cell>
                  <s-stack direction="inline" gap="small-200" align-items="center">
                    {b.status === "running" ? (
                      <Form method="post">
                        <input type="hidden" name="_action" value="cancel" />
                        <input type="hidden" name="benchmarkId" value={b.id} />
                        <s-button
                          variant="secondary"
                          tone="critical"
                          type="submit"
                          icon="stop-circle"
                          disabled={isDeleting || undefined}
                        >
                          Cancel
                        </s-button>
                      </Form>
                    ) : (
                      <>
                        {!isQuery && (b.cleanupStatus === "none" || b.cleanupStatus === "failed") && (
                          <Form method="post">
                            <input type="hidden" name="_action" value="cleanup" />
                            <input type="hidden" name="benchmarkId" value={b.id} />
                            <s-button
                              variant="secondary"
                              type="submit"
                              icon="eraser"
                              disabled={isDeleting || undefined}
                            >
                              Clean up
                            </s-button>
                          </Form>
                        )}
                        <Form method="post">
                          <input type="hidden" name="_action" value="delete" />
                          <input type="hidden" name="benchmarkId" value={b.id} />
                          <s-button
                            variant="secondary"
                            tone="critical"
                            type="submit"
                            icon="delete"
                            disabled={isDeleting || undefined}
                          >
                            Delete
                          </s-button>
                        </Form>
                      </>
                    )}
                  </s-stack>
                </s-table-cell>
              </s-table-row>
            );
            })}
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

      <NukeSection currentNuke={currentNuke} recentNukes={recentNukes} />
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
