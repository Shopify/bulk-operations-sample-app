import { useState } from "react";
import type { LoaderFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, redirect } from "react-router";
import { data } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { getBenchmarkById } from "../lib/benchmark-db.server";
import { BenchmarkResults } from "../components/BenchmarkResults";
import type { BenchmarkResultsData } from "../components/BenchmarkResults";
import { BenchmarkReplay } from "../components/BenchmarkReplay";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  const { id } = params;

  if (!id) {
    throw data({ error: "Missing benchmark id" }, { status: 400 });
  }

  const benchmark = await getBenchmarkById(id);

  if (!benchmark) {
    throw data({ error: "Benchmark not found" }, { status: 404 });
  }

  // Running benchmarks have no results — redirect to home page which shows live progress
  if (benchmark.status === "running") {
    throw redirect("/app");
  }

  // Parse JSON fields
  const bulkOperations = JSON.parse(benchmark.bulkOperations || "[]");
  const timeline = JSON.parse(benchmark.timeline || "[]");

  // Transform to BenchmarkResultsData shape.
  //
  // The DB stores `*Duration` as wall-clock ms, not timestamps. Callers
  // downstream (BenchmarkReplay in particular) need real epoch-millis
  // on `startedAt` / `finishedAt` so their relative math lines up with
  // per-op `startedAt` / `finishedAt` (which ARE stored as real epoch
  // timestamps inside `bulkOperations`). Anchor everything on
  // `createdAt` and add the duration for the finish times.
  const startedAtMs = new Date(benchmark.createdAt).getTime();
  const resultsData: BenchmarkResultsData = {
    type: (benchmark.type === "queries" ? "queries" : "mutations"),
    config: {
      productCount: benchmark.productCount,
      variantsPerProduct: benchmark.variantsPerProduct,
      queryPageSize: benchmark.queryPageSize,
    },
    startedAt: startedAtMs,
    sync: {
      completed: benchmark.syncCompleted,
      total: benchmark.syncTotal,
      errors: benchmark.syncErrors,
      done: true,
      startedAt: startedAtMs,
      finishedAt: startedAtMs + benchmark.syncDuration,
      concurrency: benchmark.syncAvgConcurrency,
      avgConcurrency: benchmark.syncAvgConcurrency,
      throttles: benchmark.syncThrottles,
    },
    bulk: {
      completed: benchmark.bulkCompleted,
      total: benchmark.bulkTotal,
      status: benchmark.bulkStatus,
      done: true,
      startedAt: startedAtMs,
      finishedAt: startedAtMs + benchmark.bulkDuration,
      error: benchmark.bulkError || undefined,
      operations: bulkOperations,
    },
    timeline,
  };

  return data({ benchmark, resultsData });
};

export default function BenchmarkDetailPage() {
  const { benchmark, resultsData } = useLoaderData<typeof loader>();
  const [replayMode, setReplayMode] = useState(false);

  // The detail page's "failed" banner would duplicate the yellow
  // "Incomplete comparison" banner that <BenchmarkResults> already
  // renders for sync/bulk count gaps. Detect the mismatch case so we
  // can show a concise red note at the top and let the full explanation
  // live in BenchmarkResults' banner instead of repeating it.
  const syncDone = benchmark.syncCompleted > 0;
  const bulkDone = benchmark.bulkCompleted > 0;
  const maxCount = Math.max(benchmark.syncCompleted, benchmark.bulkCompleted);
  const minCount = Math.min(benchmark.syncCompleted, benchmark.bulkCompleted);
  const mismatchRatio = maxCount > 0 ? (maxCount - minCount) / maxCount : 0;
  const isCountMismatch =
    benchmark.status === "failed" && syncDone && bulkDone && mismatchRatio > 0.05;

  return (
    <s-page
      heading={`Benchmark — ${benchmark.productCount} products`}
      subtitle={new Date(benchmark.createdAt).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      })}
    >
      {benchmark.status === "cancelled" && (
        <s-banner tone="info" heading="Benchmark canceled">
          You canceled this run before it finished. Partial progress is shown
          below for reference, but the sync/bulk comparison isn't meaningful
          because at least one path didn't run to completion.
        </s-banner>
      )}
      {benchmark.status === "failed" && !isCountMismatch && (
        <s-banner tone="critical" heading="Benchmark failed">
          {benchmark.bulkError ||
            "The benchmark was interrupted before it could finish. The numbers below are partial."}
        </s-banner>
      )}
      {replayMode ? (
        <BenchmarkReplay data={resultsData} onExit={() => setReplayMode(false)} />
      ) : (
        <BenchmarkResults
          data={resultsData}
          onReplay={() => setReplayMode(true)}
        />
      )}

      <div style={{ marginTop: "16px" }}>
        <s-button href="/app/benchmarks" variant="tertiary">
          ← Back to Benchmarks
        </s-button>
      </div>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
