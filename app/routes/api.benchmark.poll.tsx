import type { LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { getBenchmark } from "../lib/benchmark.server";
import { getBenchmarkById, failBenchmark } from "../lib/benchmark-db.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  const url = new URL(request.url);
  const id = url.searchParams.get("id");

  if (!id) {
    throw data({ error: "Missing benchmark id" }, { status: 400 });
  }

  // Try in-memory state first (benchmark is actively running)
  const benchmark = getBenchmark(id);

  if (benchmark) {
    const done = benchmark.sync.done && benchmark.bulk.done;

    // Strip the `plan` field from the bulk payload — it's server-side only
    // and cheap to re-derive if ever needed. Keeps the poll response lean.
    const { preparation, queuedChunks, ...bulkCore } = benchmark.bulk;

    return data({
      id: benchmark.id,
      type: benchmark.type,
      status: done ? "completed" : "running",
      config: benchmark.config,
      startedAt: benchmark.startedAt,
      sync: benchmark.sync,
      bulk: { ...bulkCore, preparation, queuedChunks },
      timeline: benchmark.timeline,
      done,
    });
  }

  // In-memory state gone — check DB
  const dbBenchmark = await getBenchmarkById(id);

  if (!dbBenchmark) {
    throw data({ error: "Benchmark not found" }, { status: 404 });
  }

  // If DB says it's still "running" but in-memory state is gone → server restarted
  if (dbBenchmark.status === "running") {
    await failBenchmark(id, "Benchmark interrupted — server restarted during execution");
    return data({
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
    });
  }

  // Completed or already failed — return DB data
  return data({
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
  });
};
