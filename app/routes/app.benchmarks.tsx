import { useEffect, useRef, useState } from "react";
import type { LoaderFunctionArgs, ActionFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, Form, useNavigation, useNavigate } from "react-router";
import { data } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
import { runBootSweep, fetchProductsCountByTag } from "../lib/benchmark.server";
import { listBenchmarks, deleteBenchmark, failBenchmark, getBenchmarkById } from "../lib/benchmark-db.server";
import { getBenchmark } from "../lib/benchmark.server";
import { runBenchmarkCleanup, deleteNukeRun } from "../lib/cleanup.server";
import { BULK_OPERATION_CANCEL } from "../lib/graphql/mutations";
import { SHARED_PRODUCT_TAG } from "../lib/product-generator";
import { formatDuration } from "../components/BenchmarkResults";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  // Clear stale `running` rows left over from a previous process before
  // we render the history table — otherwise an orphaned row would show
  // up with a green "running" badge until someone happened to poll it.
  await runBootSweep();
  // Live count of tagged products drives the Danger-zone label. Fetched
  // in parallel with the DB reads; falls back to 0 on failure so the
  // page still renders if Shopify is unreachable.
  const admin = await adminForBackgroundTask(session.shop);
  const [benchmarks, nukeTargetCount] = await Promise.all([
    listBenchmarks(),
    fetchProductsCountByTag(admin, SHARED_PRODUCT_TAG),
  ]);
  return data({ benchmarks, nukeTargetCount });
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
      return data({ error: "Test not found" }, { status: 404 });
    }
    if (bm.type === "queries") {
      return data(
        { error: "Query tests don't create products — nothing to clean up." },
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

/**
 * Capitalize a benchmark / nuke status for display. Maps the British
 * "cancelled" used in the DB to American "Canceled" for UI consistency
 * with Shopify's bulk-op terminology.
 */
function formatStatus(status: string): string {
  if (status === "cancelled" || status === "canceled") return "Canceled";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

/**
 * Relative path the cleanup flows redirect to after kicking off a bulk
 * operation. The in-app /app/bulk-operations page shows the live list of
 * the app's own bulk ops, which is exactly what users want to monitor.
 */
const BULK_OPS_PATH = "/app/bulk-operations";

function NukeSection({
  targetCount,
}: {
  /** Live count of products carrying the shared sample-app tag. */
  targetCount: number;
}) {
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleNuke = async () => {
    setIsStarting(true);
    setErrorMsg(null);
    try {
      const resp = await fetch("/api/nuke/start", { method: "POST" });
      const json = await resp.json();
      if (!resp.ok || json.error) {
        setErrorMsg(json.error || `Cleanup failed to start (${resp.status})`);
        return;
      }
      // Cleanup runs in the background as a Shopify bulk operation. Send
      // the user to the in-app Bulk Operations page to monitor progress.
      navigate(BULK_OPS_PATH);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStarting(false);
    }
  };

  return (
    <s-section heading="Danger zone">
      <s-stack direction="block" gap="base">
        <s-paragraph>
          <s-text type="strong">Delete every product this app created.</s-text>{" "}
          Scoped to products tagged{" "}
          <span style={{ display: "inline-flex", verticalAlign: "middle" }}>
            <s-badge>{SHARED_PRODUCT_TAG}</s-badge>
          </span>{" "}
          (<s-text type="strong">{targetCount.toLocaleString()}</s-text>{" "}
          {targetCount === 1 ? "product" : "products"} right now). Products you
          created without that tag won't be touched.
        </s-paragraph>

        {errorMsg && (
          <s-banner tone="critical" heading="Cleanup error" dismissible>
            {errorMsg}
          </s-banner>
        )}

        {confirmOpen ? (
          <s-box padding="base" background="subdued" border-radius="base">
            <s-stack direction="block" gap="base">
              <s-text type="strong">
                Are you sure? This will delete{" "}
                {targetCount.toLocaleString()}{" "}
                {targetCount === 1 ? "product" : "products"} tagged{" "}
                <code>{SHARED_PRODUCT_TAG}</code>.
              </s-text>
              <s-stack direction="inline" gap="base">
                <s-button
                  variant="primary"
                  tone="critical"
                  onClick={handleNuke}
                  {...(isStarting ? { loading: true } : {})}
                >
                  Yes, delete {targetCount.toLocaleString()} {targetCount === 1 ? "product" : "products"}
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
              {...(targetCount === 0 ? { disabled: true } : {})}
            >
              {targetCount === 0
                ? "No tagged products to delete"
                : `Delete ${targetCount.toLocaleString()} ${targetCount === 1 ? "product" : "products"}`}
            </s-button>
          </div>
        )}
      </s-stack>
    </s-section>
  );
}

export default function BenchmarksPage() {
  const { benchmarks, nukeTargetCount } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const navigation = useNavigation();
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

  // Tracks which row's cleanup is mid-kickoff (fetch is in flight, redirect
  // hasn't happened yet). Once we've fired the action the user gets sent
  // to Shopify's Bulk Operations list, so this only ever matters for the
  // very short window before navigation.
  const [startingCleanupId, setStartingCleanupId] = useState<string | null>(null);

  const startCleanup = async (benchmarkId: string) => {
    if (startingCleanupId) return;
    setStartingCleanupId(benchmarkId);
    try {
      const fd = new FormData();
      fd.append("_action", "cleanup");
      fd.append("benchmarkId", benchmarkId);
      const resp = await fetch("", { method: "POST", body: fd });
      if (!resp.ok) {
        setStartingCleanupId(null);
        return;
      }
      navigate(BULK_OPS_PATH);
    } catch {
      setStartingCleanupId(null);
    }
  };

  if (benchmarks.length === 0) {
    return (
      <s-page heading="Test History">
        <s-section>
          <s-empty-state
            heading="No tests yet"
            body="Run your first test to compare Sync API vs Bulk Operations performance."
          >
            <s-button href="/app" variant="primary">
              Run a Test
            </s-button>
          </s-empty-state>
        </s-section>
        <NukeSection targetCount={nukeTargetCount} />
      </s-page>
    );
  }

  return (
    <s-page heading="Test History">
      <s-section>
        <s-paragraph>
          Every test run is saved here. <s-text type="strong">Clean up</s-text>{" "}
          bulk-deletes the products a run created;{" "}
          <s-text type="strong">Delete</s-text> removes the history row itself.
        </s-paragraph>
        <div style={{ marginTop: "16px" }} />
        <s-table variant="auto">
          <s-table-header-row>
            <s-table-header list-slot="primary">Date</s-table-header>
            <s-table-header list-slot="labeled">Kind</s-table-header>
            <s-table-header list-slot="labeled">Status</s-table-header>
            <s-table-header list-slot="labeled">Products</s-table-header>
            <s-table-header list-slot="labeled">Variants</s-table-header>
            <s-table-header list-slot="labeled">Result</s-table-header>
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
                  {/* Just the raw bulk/sync timings — de-emphasizing the
                      "winning" framing in line with the results page. */}
                  {b.status === "completed" ? (
                    <div style={{ whiteSpace: "nowrap" }}>
                      {formatDuration(b.bulkDuration)} bulk ·{" "}
                      {formatDuration(b.syncDuration)} sync
                    </div>
                  ) : (
                    <s-text color="subdued">—</s-text>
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
                          <s-button
                            variant="secondary"
                            icon="eraser"
                            onClick={() => startCleanup(b.id)}
                            disabled={
                              isDeleting ||
                              (startingCleanupId !== null && startingCleanupId !== b.id) ||
                              undefined
                            }
                            {...(startingCleanupId === b.id ? { loading: true } : {})}
                          >
                            Clean up
                          </s-button>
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

      <NukeSection targetCount={nukeTargetCount} />
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
