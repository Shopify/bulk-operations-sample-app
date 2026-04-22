import type { LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { getBenchmark } from "../lib/benchmark.server";
import { getBenchmarkById, failBenchmark } from "../lib/benchmark-db.server";

/**
 * Shape a benchmark for the UI. Prefers in-memory state (live run), falls
 * back to the DB row for completed/failed/interrupted runs. Returns null
 * when the id isn't known at all.
 *
 * Exported so the `/app/run` loader can eagerly seed `pollData` instead of
 * waiting for the client-side poll to arrive — eliminates the first-render
 * flicker where a resumed run briefly shows a "Queued… / Chunk 0 of 0"
 * placeholder before real data lands.
 */
export async function readBenchmarkForPoll(id: string) {
  const benchmark = getBenchmark(id);

  if (benchmark) {
    const done = benchmark.sync.done && benchmark.bulk.done;
    const { preparation, queuedChunks, ...bulkCore } = benchmark.bulk;
    return {
      id: benchmark.id,
      type: benchmark.type,
      status: done ? "completed" : "running",
      config: benchmark.config,
      startedAt: benchmark.startedAt,
      sync: benchmark.sync,
      bulk: { ...bulkCore, preparation, queuedChunks },
      timeline: benchmark.timeline,
      done,
    };
  }

  const dbBenchmark = await getBenchmarkById(id);
  if (!dbBenchmark) return null;

  // If DB says it's still "running" but in-memory state is gone → server
  // restarted during the run. Mark as failed and return that shape.
  if (dbBenchmark.status === "running") {
    await failBenchmark(
      id,
      "Benchmark interrupted — server restarted during execution",
    );
    return {
      id: dbBenchmark.id,
      type: dbBenchmark.type,
      status: "failed",
      config: {
        productCount: dbBenchmark.productCount,
        variantsPerProduct: dbBenchmark.variantsPerProduct,
        queryPageSize: dbBenchmark.queryPageSize,
      },
      startedAt: new Date(dbBenchmark.createdAt).getTime(),
      sync: {
        completed: dbBenchmark.syncCompleted,
        total: dbBenchmark.syncTotal,
        errors: dbBenchmark.syncErrors,
        done: true,
        startedAt: 0,
        finishedAt: dbBenchmark.syncDuration,
        concurrency: dbBenchmark.syncAvgConcurrency,
        avgConcurrency: dbBenchmark.syncAvgConcurrency,
        throttles: dbBenchmark.syncThrottles,
      },
      bulk: {
        completed: dbBenchmark.bulkCompleted,
        total: dbBenchmark.bulkTotal,
        status: "FAILED",
        done: true,
        startedAt: 0,
        finishedAt: dbBenchmark.bulkDuration,
        error: "Benchmark interrupted — server restarted during execution",
        operations: JSON.parse(dbBenchmark.bulkOperations || "[]"),
      },
      timeline: JSON.parse(dbBenchmark.timeline || "[]"),
      done: true,
    };
  }

  // Completed or already failed — return DB data.
  return {
    id: dbBenchmark.id,
    type: dbBenchmark.type,
    status: dbBenchmark.status,
    config: {
      productCount: dbBenchmark.productCount,
      variantsPerProduct: dbBenchmark.variantsPerProduct,
      queryPageSize: dbBenchmark.queryPageSize,
    },
    startedAt: new Date(dbBenchmark.createdAt).getTime(),
    sync: {
      completed: dbBenchmark.syncCompleted,
      total: dbBenchmark.syncTotal,
      errors: dbBenchmark.syncErrors,
      done: true,
      startedAt: 0,
      finishedAt: dbBenchmark.syncDuration,
      concurrency: dbBenchmark.syncAvgConcurrency,
      avgConcurrency: dbBenchmark.syncAvgConcurrency,
      throttles: dbBenchmark.syncThrottles,
    },
    bulk: {
      completed: dbBenchmark.bulkCompleted,
      total: dbBenchmark.bulkTotal,
      status: dbBenchmark.bulkStatus,
      done: true,
      startedAt: 0,
      finishedAt: dbBenchmark.bulkDuration,
      error: dbBenchmark.bulkError || undefined,
      operations: JSON.parse(dbBenchmark.bulkOperations || "[]"),
    },
    timeline: JSON.parse(dbBenchmark.timeline || "[]"),
    done: true,
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  const url = new URL(request.url);
  const id = url.searchParams.get("id");

  if (!id) {
    throw data({ error: "Missing benchmark id" }, { status: 400 });
  }

  const result = await readBenchmarkForPoll(id);
  if (!result) {
    throw data({ error: "Benchmark not found" }, { status: 404 });
  }
  return data(result);
};
