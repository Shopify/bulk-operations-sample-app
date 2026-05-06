import { useEffect, useRef, useState } from "react";
import type { LoaderFunctionArgs, ActionFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, Form, useNavigation, useRevalidator } from "react-router";
import { data } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
import { runBootSweep } from "../lib/benchmark.server";
import { listBenchmarks, deleteBenchmark, failBenchmark, getBenchmarkById } from "../lib/benchmark-db.server";
import { getBenchmark } from "../lib/benchmark.server";
import { runBenchmarkCleanup, getCurrentNukeRun, listNukeRuns, deleteNukeRun } from "../lib/cleanup.server";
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

  // Nuke-run row deletion — separate id field to avoid colliding with
  // benchmarkId and to make the action endpoint explicit.
  if (action === "deleteNuke") {
    const nukeRunId = formData.get("nukeRunId");
    if (typeof nukeRunId !== "string") {
      return data({ error: "Missing nukeRunId" }, { status: 400 });
    }
    try {
      await deleteNukeRun(nukeRunId);
      return data({ ok: true });
    } catch (err) {
      return data(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 409 },
      );
    }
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

/**
 * Two-part date formatter — returns the date and time as separate strings
 * so the table can stack them on two lines instead of letting the browser
 * wrap a long single-line label across three lines ("May 5," / "2026," /
 * "2:09 PM"). The year is dropped when it matches the current year, since
 * 99% of rows are recent.
 */
function formatDateParts(date: string | Date): { date: string; time: string } {
  const d = typeof date === "string" ? new Date(date) : date;
  const isCurrentYear = d.getFullYear() === new Date().getFullYear();
  const dateStr = d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(isCurrentYear ? {} : { year: "numeric" }),
  });
  const timeStr = d.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  return { date: dateStr, time: timeStr };
}

/** Single-line variant kept for the small Recent-nuke-runs table. */
function formatDate(date: string | Date): string {
  const { date: d, time } = formatDateParts(date);
  return `${d} · ${time}`;
}

/**
 * Capitalize a benchmark / nuke status for display. Maps the British
 * "cancelled" used in the DB to American "Canceled" for UI consistency
 * with Shopify's bulk-op terminology.
 */
function formatStatus(status: string): string {
  if (status === "cancelled" || status === "canceled") return "Canceled";
  return status.charAt(0).toUpperCase() + status.slice(1);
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
  guardSubmit,
}: {
  currentNuke: any;
  recentNukes: any[];
  /** Page-level synchronous double-submit guard. See BenchmarksPage. */
  guardSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
}) {
  const revalidator = useRevalidator();
  const navigation = useNavigation();
  const [isStarting, setIsStarting] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Per-row loading flag: matches a specific Delete submission against
  // the currently in-flight navigation so only the clicked row's
  // button shows the loading spinner, not all of them.
  const deletingNukeId =
    navigation.state === "submitting" &&
    navigation.formData?.get("_action") === "deleteNuke"
      ? (navigation.formData.get("nukeRunId") as string | null)
      : null;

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
                <s-table-header>Actions</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {recentNukes.map((n) => {
                  const isTerminal = [
                    "completed",
                    "failed",
                    "cancelled",
                  ].includes(n.status);
                  return (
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
                          {formatStatus(n.status)}
                        </s-badge>
                      </s-table-cell>
                      <s-table-cell>{n.productCount.toLocaleString()}</s-table-cell>
                      <s-table-cell>{n.deletedCount.toLocaleString()}</s-table-cell>
                      <s-table-cell>
                        {isTerminal ? (
                          <Form method="post" onSubmit={guardSubmit}>
                            <input type="hidden" name="_action" value="deleteNuke" />
                            <input type="hidden" name="nukeRunId" value={n.id} />
                            <s-button
                              variant="secondary"
                              tone="critical"
                              type="submit"
                              icon="delete"
                              {...(deletingNukeId === n.id
                                ? { loading: true, disabled: true }
                                : {})}
                            >
                              Delete
                            </s-button>
                          </Form>
                        ) : (
                          <s-text color="subdued">—</s-text>
                        )}
                      </s-table-cell>
                    </s-table-row>
                  );
                })}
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

  // Synchronous double-submit guard. `disabled={isDeleting}` only applies
  // AFTER React Router updates `navigation.state`, which lags the click
  // event by one or more render frames. A fast double-click submits twice
  // in that window and the second request hits a row that no longer
  // exists — Prisma throws `P2025` and the user sees an Application Error.
  // This ref is flipped synchronously inside `onSubmit`, so the second
  // submit is intercepted by `event.preventDefault()` before it leaves
  // the form. Reset whenever navigation settles back to idle.
  const submittingRef = useRef(false);
  useEffect(() => {
    if (navigation.state === "idle") submittingRef.current = false;
  }, [navigation.state]);
  const guardSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    if (submittingRef.current) {
      e.preventDefault();
      return;
    }
    submittingRef.current = true;
  };

  // Per-row loading flags. `useNavigation()` exposes `formData` during a
  // submission; we match on the hidden `_action` + `benchmarkId` fields
  // so only the clicked row's button shows its loading spinner. All other
  // rows keep their `disabled` state (via `isDeleting`) to prevent
  // double-submits across the page, but don't spin.
  const submittingAction =
    navigation.state === "submitting"
      ? (navigation.formData?.get("_action") as string | null)
      : null;
  const submittingBenchmarkId =
    navigation.state === "submitting"
      ? (navigation.formData?.get("benchmarkId") as string | null)
      : null;
  const isRowBusy = (rowId: string, forAction: string) =>
    submittingBenchmarkId === rowId && submittingAction === forAction;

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
        <NukeSection
          currentNuke={currentNuke}
          recentNukes={recentNukes}
          guardSubmit={guardSubmit}
        />
      </s-page>
    );
  }

  return (
    <s-page heading="Benchmark History">
      <s-section>
        <s-paragraph>
          Every benchmark run is saved here. <s-text type="strong">Clean up</s-text>{" "}
          bulk-deletes the products a run created;{" "}
          <s-text type="strong">Delete</s-text> removes the history row itself.
        </s-paragraph>
        <s-table variant="auto">
          <s-table-header-row>
            <s-table-header list-slot="primary">Date</s-table-header>
            <s-table-header list-slot="labeled">Kind</s-table-header>
            <s-table-header list-slot="labeled">Status</s-table-header>
            <s-table-header list-slot="labeled">Products</s-table-header>
            <s-table-header list-slot="labeled">Variants</s-table-header>
            <s-table-header list-slot="labeled">Result</s-table-header>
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
                  {(() => {
                    const { date, time } = formatDateParts(b.createdAt);
                    const href =
                      b.status === "running"
                        ? runningHref
                        : `/app/benchmarks/${b.id}`;
                    return (
                      // Block stack so the date and time render on two lines
                      // — keeps the column narrow without a three-line wrap
                      // of "Month Day, YYYY, h:mm AM/PM". `whiteSpace: nowrap`
                      // on each child stops the auto-fit table from breaking
                      // "May 5" into two lines mid-content when squeezed.
                      <div style={{ whiteSpace: "nowrap" }}>
                        <s-stack direction="block" gap="small-100">
                          <s-link href={href}>{date}</s-link>
                          <s-text color="subdued">{time}</s-text>
                        </s-stack>
                      </div>
                    );
                  })()}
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
                    // Add an alert icon to failed badges so they pop out
                    // of the table at a glance — the critical tone alone
                    // (light pink) gets lost between the other statuses.
                    icon={b.status === "failed" ? "alert-triangle" : undefined}
                  >
                    {formatStatus(b.status)}
                  </s-badge>
                </s-table-cell>
                <s-table-cell>{b.productCount.toLocaleString()}</s-table-cell>
                <s-table-cell>{isQuery ? "—" : b.variantsPerProduct}</s-table-cell>
                <s-table-cell>
                  {/* Combined Result cell: winner badge + speedup on the
                      first line, raw sync/bulk durations on the second.
                      Replaces the old four-column Winner/Speedup/Sync
                      Time/Bulk Time block, which on failed rows showed
                      four "—" cells of dead weight. */}
                  {b.status === "completed" ? (
                    <div style={{ whiteSpace: "nowrap" }}>
                      <s-stack direction="block" gap="small-100">
                        <s-stack
                          direction="inline"
                          gap="small-200"
                          align-items="center"
                        >
                          <s-text type="strong">
                            {b.winner === "bulk"
                              ? "Bulk wins"
                              : b.winner === "sync"
                                ? "Sync wins"
                                : "Tie"}
                          </s-text>
                          <s-badge
                            tone={(b.winner === "bulk" ? "success" : "info") as any}
                          >
                            {b.speedup.toFixed(1)}x
                          </s-badge>
                        </s-stack>
                        <s-text color="subdued">
                          {formatDuration(b.bulkDuration)} bulk ·{" "}
                          {formatDuration(b.syncDuration)} sync
                        </s-text>
                      </s-stack>
                    </div>
                  ) : (
                    <s-text color="subdued">—</s-text>
                  )}
                </s-table-cell>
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
                        // Full error in `title` so the user can hover to read
                        // the long form; in the cell we show a tight
                        // single-line preview to keep the column narrow.
                        <span
                          title={b.cleanupError}
                          style={{
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                            maxWidth: "180px",
                          }}
                        >
                          <s-text color="subdued">{b.cleanupError}</s-text>
                        </span>
                      )}
                    </s-stack>
                  )}
                </s-table-cell>
                <s-table-cell>
                  <s-stack direction="inline" gap="small-200" align-items="center">
                    {b.status === "running" ? (
                      <Form method="post" onSubmit={guardSubmit}>
                        <input type="hidden" name="_action" value="cancel" />
                        <input type="hidden" name="benchmarkId" value={b.id} />
                        <s-button
                          variant="secondary"
                          tone="critical"
                          type="submit"
                          icon="stop-circle"
                          disabled={isDeleting || undefined}
                          {...(isRowBusy(b.id, "cancel") ? { loading: true } : {})}
                        >
                          Cancel
                        </s-button>
                      </Form>
                    ) : (
                      <>
                        {!isQuery && (b.cleanupStatus === "none" || b.cleanupStatus === "failed") && (
                          <Form method="post" onSubmit={guardSubmit}>
                            <input type="hidden" name="_action" value="cleanup" />
                            <input type="hidden" name="benchmarkId" value={b.id} />
                            <s-button
                              variant="secondary"
                              type="submit"
                              icon="eraser"
                              disabled={isDeleting || undefined}
                              {...(isRowBusy(b.id, "cleanup") ? { loading: true } : {})}
                            >
                              Clean up
                            </s-button>
                          </Form>
                        )}
                        <Form method="post" onSubmit={guardSubmit}>
                          <input type="hidden" name="_action" value="delete" />
                          <input type="hidden" name="benchmarkId" value={b.id} />
                          <s-button
                            variant="secondary"
                            tone="critical"
                            type="submit"
                            icon="delete"
                            disabled={isDeleting || undefined}
                            {...(isRowBusy(b.id, "delete") ? { loading: true } : {})}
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

      <NukeSection
        currentNuke={currentNuke}
        recentNukes={recentNukes}
        guardSubmit={guardSubmit}
      />
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
