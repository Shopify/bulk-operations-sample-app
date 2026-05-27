import { useState, useEffect, useCallback, useRef } from "react";
import type { LoaderFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, redirect } from "react-router";
import { data } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { getRunningBenchmark, listMutationBenchmarkTags } from "../lib/benchmark-db.server";
import { runBootSweep, fetchProductsCount } from "../lib/benchmark.server";
import { getCurrentNukeRun } from "../lib/cleanup.server";
import { readBenchmarkForPoll } from "./api.benchmark.poll";
import { MutationBenchmarkForm } from "../components/MutationBenchmarkForm";
import { QueryBenchmarkForm } from "../components/QueryBenchmarkForm";
import { BenchmarkPreparing } from "../components/BenchmarkPreparing";
import { BenchmarkProgress } from "../components/BenchmarkProgress";
import { BenchmarkResults } from "../components/BenchmarkResults";
import { BenchmarkReplay } from "../components/BenchmarkReplay";

type BenchmarkType = "mutations" | "queries";

function normalizeType(value: string | null): BenchmarkType {
  return value === "queries" ? "queries" : "mutations";
}

/**
 * Scope option for the query test. The user picks one of these to decide what
 * the export operates on — the entire catalog or just the products written by
 * a specific past mutation run.
 *
 * `dateRange` is `null` for "all products" and an ISO 8601 `{ start, end }`
 * window (the source run's `createdAt` → `updatedAt`) for a specific past
 * test. `count` is sourced live from Shopify so cleaned-up runs drop out
 * automatically.
 */
type QueryScope = {
  label: string;
  dateRange: { start: string; end: string } | null;
  count: number;
};

/**
 * Build the list of scope options shown in the query test's "What to export"
 * select. Always includes "All products"; appends one entry per recent
 * mutation test whose tag still has live products in the store.
 *
 * Each lookup is one `productsCount` GraphQL call, run in parallel. Skipped
 * entirely when the user isn't on the query config phase (running or wrong
 * test type) so we don't pay the API cost on resume-to-progress loads.
 */
async function loadQueryScopes(shop: string): Promise<QueryScope[]> {
  try {
    const admin = await adminForBackgroundTask(shop);
    const recentRuns = await listMutationBenchmarkTags(10);

    const runRanges = recentRuns.map((r) => ({
      start: r.createdAt.toISOString(),
      end: r.updatedAt.toISOString(),
    }));
    const [totalCount, ...runCounts] = await Promise.all([
      fetchProductsCount(admin),
      ...runRanges.map((range) => fetchProductsCount(admin, range)),
    ]);

    const scopes: QueryScope[] = [
      { label: "All products", dateRange: null, count: totalCount },
    ];
    recentRuns.forEach((run, i) => {
      const count = runCounts[i] ?? 0;
      if (count > 0) {
        const dateLabel = run.createdAt.toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
        });
        scopes.push({
          label: `Test from ${dateLabel} (${run.productTag})`,
          dateRange: runRanges[i]!,
          count,
        });
      }
    });
    return scopes;
  } catch (err) {
    console.warn("[loader] Failed to load query scopes:", err);
    return [];
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  // Clear stale `running` rows from a previous process before the running-
  // benchmark guard below consults the DB — otherwise a restart-orphaned
  // row would falsely "resume" the user into a run that's already dead.
  await runBootSweep();

  const url = new URL(request.url);
  const benchmarkType = normalizeType(url.searchParams.get("type"));

  // Check if there's a benchmark currently running, or a store-wide delete
  // in progress. Either one should block starting a new benchmark.
  try {
    const [running, activeNuke] = await Promise.all([
      getRunningBenchmark(),
      getCurrentNukeRun(),
    ]);

    // If a nuke is in flight, the user can't run anything — bounce back to
    // the landing page so they see the context + the active-job banner.
    if (activeNuke) {
      throw redirect("/app");
    }

    // If a benchmark is already running and its type doesn't match the URL,
    // redirect to the matching URL so we resume the right run (e.g. you hit
    // Run Mutation while a query run is active — we should take you to the
    // query progress view, not show a mutation preparing screen).
    if (running && running.type !== benchmarkType) {
      throw redirect(`/app/run?type=${running.type}`);
    }

    // If a benchmark is in flight, pre-fetch its current poll shape so the
    // page renders real progress immediately instead of flashing the
    // "Queued… / Chunk 0 of 0" placeholder while the client waits for the
    // first /api/benchmark/poll request to return.
    const initialPollData = running
      ? await readBenchmarkForPoll(running.id).catch((err) => {
          console.warn("[loader] Failed to pre-fetch poll data:", err);
          return null;
        })
      : null;

    // For the query config phase, populate the scope select with All Products
    // plus any past mutation runs whose tags still have live products. Skip
    // when resuming an in-flight run or when this is the mutation page —
    // both make a few hundred ms of API calls pure waste.
    const queryScopes =
      !running && benchmarkType === "queries"
        ? await loadQueryScopes(session.shop)
        : [];

    return data({
      benchmarkType,
      runningBenchmarkId: running?.id ?? null,
      initialPollData,
      nukeStatus: null,
      nukeProductCount: 0,
      nukeDeletedCount: 0,
      queryScopes,
    });
  } catch (error) {
    // Re-throw redirects — only catch genuine loader errors.
    if (error instanceof Response) throw error;
    console.error("[loader] Failed to check running jobs:", error);
    return data({
      benchmarkType,
      runningBenchmarkId: null,
      initialPollData: null,
      nukeStatus: null,
      nukeProductCount: 0,
      nukeDeletedCount: 0,
      queryScopes: [],
    });
  }
};

type Phase = "config" | "running" | "complete" | "failed" | "cancelled";

interface PollData {
  type?: "mutations" | "queries";
  config: { productCount: number; variantsPerProduct: number; queryPageSize?: number };
  status?: string;
  startedAt: number;
  sync: {
    completed: number;
    total: number;
    errors: number;
    done: boolean;
    startedAt: number;
    finishedAt?: number;
    concurrency: number;
    avgConcurrency?: number;
    throttles: number;
  };
  bulk: {
    completed: number;
    total: number;
    status: string;
    done: boolean;
    startedAt: number;
    finishedAt?: number;
    error?: string;
    operations: Array<{
      index: number;
      operationId?: string;
      status: string;
      completed: number;
      total: number;
      startedAt: number;
      finishedAt?: number;
      error?: string;
    }>;
    preparation?: {
      stage: "idle" | "generating" | "uploading" | "ready";
      totalChunks: number;
      generatedChunks: number;
      uploadedChunks: number;
      estimatedTotalBytes: number;
      uploadedBytes: number;
      message?: string;
      startedAt: number;
      finishedAt?: number;
    };
    queuedChunks?: number;
  };
  timeline: Array<{
    timestamp: number;
    syncCompleted: number;
    bulkCompleted: number;
    bulkOps?: number[];
  }>;
  done: boolean;
}

export default function RunBenchmark() {
  const shopify = useAppBridge();
  const {
    benchmarkType,
    runningBenchmarkId,
    initialPollData,
    nukeStatus: initialNukeStatus,
    nukeProductCount: initialNukeProductCount,
    nukeDeletedCount: initialNukeDeletedCount,
    queryScopes,
  } = useLoaderData<typeof loader>();

  const pageHeading = benchmarkType === "queries"
    ? "Bulk Query Test"
    : "Bulk Mutation Test";

  // Auto-resume if a benchmark is running. The loader pre-fetches poll
  // data for any in-flight run so we skip the one-tick "Queued… / Chunk 0
  // of 0" placeholder that used to flash before the first client poll.
  const [phase, setPhase] = useState<Phase>(runningBenchmarkId ? "running" : "config");
  const [benchmarkId, setBenchmarkId] = useState<string | null>(runningBenchmarkId);
  const [isStarting, setIsStarting] = useState(false);
  const [pollData, setPollData] = useState<PollData | null>(
    (initialPollData as PollData | null) ?? null,
  );
  const [pollError, setPollError] = useState<string | null>(null);
  const [isCanceling, setIsCanceling] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  // When true, show `<BenchmarkReplay>` instead of `<BenchmarkResults>`
  // for the completed benchmark. Exiting replay flips this back off.
  const [replayMode, setReplayMode] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Track the live nuke state. We keep polling while in config phase so the
  // form re-enables as soon as the store-wide delete finishes.
  const [nukeStatus, setNukeStatus] = useState<string | null>(initialNukeStatus);
  const [nukeProductCount, setNukeProductCount] = useState<number>(initialNukeProductCount);
  const [nukeDeletedCount, setNukeDeletedCount] = useState<number>(initialNukeDeletedCount);

  useEffect(() => {
    if (phase !== "config") return;
    let cancelled = false;
    const pollNuke = async () => {
      try {
        const resp = await fetch("/api/nuke/status");
        if (!resp.ok) return;
        const json = await resp.json();
        if (cancelled) return;
        setNukeStatus(json.current?.status ?? null);
        setNukeProductCount(json.current?.productCount ?? 0);
        setNukeDeletedCount(json.current?.deletedCount ?? 0);
      } catch {
        // ignore
      }
    };
    pollNuke();
    const id = setInterval(pollNuke, 3000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [phase]);

  const isNukeActive = nukeStatus !== null;

  const stopPolling = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  const startBenchmark = useCallback(
    async (
      productCount: number,
      variantsPerProduct: number,
      operationsCount: number,
      autoCleanup: boolean,
      extras: {
        queryPageSize?: number;
        dateRange?: { start: string; end: string } | null;
        includeVariants?: boolean;
      } = {},
    ) => {
      setIsStarting(true);
      setPollError(null);

      try {
        const formData = new FormData();
        formData.append("type", benchmarkType);
        formData.append("productCount", String(productCount));
        formData.append("variantsPerProduct", String(variantsPerProduct));
        formData.append("operationsCount", String(operationsCount));
        formData.append("autoCleanup", autoCleanup ? "true" : "false");
        if (extras.queryPageSize) {
          formData.append("queryPageSize", String(extras.queryPageSize));
        }
        if (extras.dateRange) {
          formData.append("dateRangeStart", extras.dateRange.start);
          formData.append("dateRangeEnd", extras.dateRange.end);
        }
        if (extras.includeVariants === false) {
          formData.append("includeVariants", "false");
        }

        const response = await fetch("/api/benchmark/start", {
          method: "POST",
          body: formData,
        });

        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("application/json")) {
          throw new Error(`Server returned non-JSON response (${response.status}). Try refreshing the page.`);
        }

        const result = await response.json();

        if (!response.ok || result.error) {
          // 409 Conflict with a runningBenchmarkId means someone else (or
          // another tab) started a benchmark in between our loader check
          // and this submit. Don't error out — resume that run instead.
          if (
            response.status === 409 &&
            typeof result.runningBenchmarkId === "string"
          ) {
            if (result.runningBenchmarkType && result.runningBenchmarkType !== benchmarkType) {
              // Wrong type — navigate to the matching runner page so the
              // loader's redirect lines everything up.
              window.location.href = `/app/run?type=${result.runningBenchmarkType}`;
              return;
            }
            setBenchmarkId(result.runningBenchmarkId);
            setPhase("running");
            shopify.toast.show(
              "Test was already running — resuming it instead.",
            );
            return;
          }
          throw new Error(result.error || `Failed to start test: ${response.statusText}`);
        }

        setBenchmarkId(result.benchmarkId);
        setPhase("running");
      } catch (error) {
        setPollError(error instanceof Error ? error.message : "Failed to start test");
        shopify.toast.show("Failed to start test", { isError: true });
      } finally {
        setIsStarting(false);
      }
    },
    [shopify, benchmarkType],
  );

  // Polling effect
  useEffect(() => {
    if (phase !== "running" || !benchmarkId) return;

    const poll = async () => {
      try {
        const response = await fetch(`/api/benchmark/poll?id=${benchmarkId}`);
        if (!response.ok) {
          if (response.status === 404) {
            setPollError("Test expired or not found. The server may have restarted.");
            stopPolling();
            setPhase("config");
            return;
          }
          return;
        }

        const result: PollData = await response.json();
        setPollData(result);

        if (result.status === "failed") {
          stopPolling();
          setPhase("failed");
          shopify.toast.show("Test failed", { isError: true });
          return;
        }

        if (result.status === "cancelled") {
          stopPolling();
          setPhase("cancelled");
          return;
        }

        if (result.done) {
          stopPolling();
          setPhase("complete");
          shopify.toast.show("Test complete!");
        }
      } catch {
        // Transient network error — keep polling
      }
    };

    // Poll immediately, then every 2s. 1s felt unnecessarily aggressive
    // — every poll runs `authenticate.admin()` on the server (JWT verify
    // + session-store read + auth strategy), which is ~60/min of work
    // just to serve the same in-memory state. 2s still reads as live and
    // halves the per-benchmark auth volume.
    poll();
    intervalRef.current = setInterval(poll, 2000);

    return stopPolling;
  }, [phase, benchmarkId, stopPolling, shopify]);

  const handleReset = useCallback(() => {
    stopPolling();
    setPhase("config");
    setBenchmarkId(null);
    setPollData(null);
    setPollError(null);
    setReplayMode(false);
  }, [stopPolling]);

  return (
    <s-page heading={pageHeading}>
      {pollError && (
        <s-banner tone="critical" heading="Error" dismissible>
          {pollError}
        </s-banner>
      )}

      {phase === "config" && isNukeActive && (
        <s-banner tone="warning" heading="Store-wide delete in progress">
          <s-paragraph>
            A <s-text type="strong">delete-all-products</s-text> job is currently running
            ({nukeStatus === "querying"
              ? "finding products to delete"
              : nukeStatus === "deleting"
                ? `deleted ${nukeDeletedCount.toLocaleString()} of ${nukeProductCount.toLocaleString()}`
                : nukeStatus}).
            You can't start a new test until it finishes — the nuke and
            the test would fight over the same rate-limit bucket and
            produce misleading numbers.
          </s-paragraph>
          <s-paragraph>
            Track progress on the <s-link href="/app/benchmarks">Test History</s-link> page.
          </s-paragraph>
        </s-banner>
      )}

      {phase === "config" && benchmarkType === "queries" && (
        <QueryBenchmarkForm
          onSubmit={({ dateRange, includeVariants }) =>
            startBenchmark(0, 0, 1, false, { dateRange, includeVariants })
          }
          isLoading={isStarting}
          disabled={isNukeActive}
          scopes={queryScopes}
        />
      )}

      {phase === "config" && benchmarkType === "mutations" && (
        <MutationBenchmarkForm
          onSubmit={startBenchmark}
          isLoading={isStarting}
          disabled={isNukeActive}
        />
      )}

      {phase === "running" && pollData && benchmarkType === "mutations" &&
        pollData.bulk.preparation &&
        pollData.bulk.preparation.stage !== "ready" &&
        !pollData.bulk.preparation.finishedAt && (
          <BenchmarkPreparing
            productCount={pollData.config.productCount}
            variantsPerProduct={pollData.config.variantsPerProduct}
            preparation={pollData.bulk.preparation}
          />
        )}

      {phase === "running" && pollData &&
        (benchmarkType === "queries" ||
          !pollData.bulk.preparation ||
          pollData.bulk.preparation.stage === "ready" ||
          pollData.bulk.preparation.finishedAt) && (
        <BenchmarkProgress
          data={pollData}
          isCanceling={isCanceling}
          isRefreshing={isRefreshing}
          onRefresh={async () => {
            if (!benchmarkId) return;
            setIsRefreshing(true);
            try {
              const formData = new FormData();
              formData.append("benchmarkId", benchmarkId);
              const resp = await fetch("/api/benchmark/refresh", { method: "POST", body: formData });
              const result = await resp.json();
              if (result.success) {
                shopify.toast.show(`Refreshed: ${result.nodesReturned} ops found`);
              } else {
                shopify.toast.show(result.error || "Refresh failed", { isError: true });
              }
            } catch {
              shopify.toast.show("Refresh failed", { isError: true });
            } finally {
              setIsRefreshing(false);
            }
          }}
          onCancel={async () => {
            if (!benchmarkId) return;
            setIsCanceling(true);
            try {
              const formData = new FormData();
              formData.append("benchmarkId", benchmarkId);
              await fetch("/api/benchmark/cancel", { method: "POST", body: formData });
              stopPolling();
              handleReset();
              shopify.toast.show("Test canceled");
            } catch {
              shopify.toast.show("Failed to cancel", { isError: true });
            } finally {
              setIsCanceling(false);
            }
          }}
        />
      )}

      {phase === "running" && !pollData && benchmarkType === "mutations" && (
        <BenchmarkPreparing
          productCount={0}
          variantsPerProduct={0}
          preparation={{
            stage: "idle",
            totalChunks: 0,
            generatedChunks: 0,
            uploadedChunks: 0,
            estimatedTotalBytes: 0,
            uploadedBytes: 0,
            startedAt: Date.now(),
          }}
          initializing
        />
      )}

      {phase === "running" && !pollData && benchmarkType === "queries" && (
        <s-section heading="Starting query test…">
          <s-paragraph>
            Counting products and kicking off both the paginated query and the
            bulk query. Progress will appear in a moment.
          </s-paragraph>
        </s-section>
      )}

      {phase === "complete" && pollData && (
        replayMode ? (
          <BenchmarkReplay
            data={pollData as any}
            onExit={() => setReplayMode(false)}
          />
        ) : (
          <BenchmarkResults
            data={pollData}
            onReset={handleReset}
            onReplay={() => setReplayMode(true)}
          />
        )
      )}

      {phase === "failed" && pollData && (
        <>
          <s-banner tone="critical" heading="Test failed">
            {pollData.bulk.error || "The test was interrupted. The server may have restarted during execution."}
          </s-banner>
          {(pollData.sync.completed > 0 || pollData.bulk.completed > 0) && (
            <BenchmarkResults data={pollData} onReset={handleReset} />
          )}
          {pollData.sync.completed === 0 && pollData.bulk.completed === 0 && (
            <div style={{ marginTop: "16px" }}>
              <s-button variant="primary" onClick={handleReset}>
                Try Again
              </s-button>
            </div>
          )}
        </>
      )}

      {phase === "cancelled" && pollData && (
        <>
          <s-banner tone="info" heading="Test canceled">
            You canceled this run. Partial progress is shown below, but the
            sync/bulk comparison isn't meaningful because at least one path
            didn't run to completion.
          </s-banner>
          {(pollData.sync.completed > 0 || pollData.bulk.completed > 0) && (
            <BenchmarkResults data={pollData} onReset={handleReset} />
          )}
          <div style={{ marginTop: "16px" }}>
            <s-button variant="primary" onClick={handleReset}>
              Start another test
            </s-button>
          </div>
        </>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
