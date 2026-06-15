import type { LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import {
  getBenchmark,
  getProcessBootedAt,
  runBootSweep,
} from "../lib/benchmark.server";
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
  // Ensure the boot sweep has completed before we make any "running row
  // with no in-memory state" judgment — otherwise a row that the sweep
  // is about to fail could still briefly look "running" to us and we'd
  // stamp it with a less precise error message.
  await runBootSweep();

  const benchmark = getBenchmark(id);

  if (benchmark) {
    const done = benchmark.sync.done && benchmark.bulk.done;
    const { preparation, queuedChunks, ...bulkCore } = benchmark.bulk;
    return {
      id: benchmark.id,
      type: benchmark.type,
      status: done ? "completed" : "running",
      config: benchmark.config,
      // Per-run cleanup tag stamped on every product. Surfaced in the UI
      // so the user can see the safety net and (if needed) look up
      // products in the admin via `tag:<productTag>`.
      productTag: benchmark.productTag || undefined,
      // Query-only selections, surfaced so the progress view can echo
      // what the user chose. Undefined for mutation runs.
      queryFilterRange: benchmark.queryFilterRange,
      queryIncludeVariants: benchmark.queryIncludeVariants,
      startedAt: benchmark.startedAt,
      sync: benchmark.sync,
      bulk: { ...bulkCore, preparation, queuedChunks },
      timeline: benchmark.timeline,
      done,
    };
  }

  const dbBenchmark = await getBenchmarkById(id);
  if (!dbBenchmark) return null;

  // DB says "running" but we have no in-memory state. Two sub-cases we
  // want to disambiguate for a clearer error message:
  //
  //  (a) The row was created BEFORE this process booted. The server
  //      restarted under an in-flight run — most likely a deploy, crash,
  //      or `shopify app dev` restart. The boot sweep above should have
  //      already flipped this row to `failed` with an accurate timestamp,
  //      so this branch is mostly a safety net.
  //
  //  (b) The row was created AFTER this process booted but its state is
  //      somehow missing. That should be nearly impossible because
  //      `createBenchmark` inserts into the in-memory map synchronously
  //      before the DB insert, but it's still possible if `globalThis`
  //      was cleared by something exotic. Report it differently so we
  //      can see this case in the logs if it ever shows up.
  if (dbBenchmark.status === "running") {
    const bootedAt = getProcessBootedAt();
    const rowCreatedAt = new Date(dbBenchmark.createdAt).getTime();
    const bootTs = new Date(bootedAt).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    const reason =
      rowCreatedAt < bootedAt
        ? `Benchmark was running when the server restarted at ${bootTs} — ` +
          `in-memory state was lost and the run can't be resumed.`
        : `Benchmark runner is missing from in-memory state. The process ` +
          `may have crashed or the global state was cleared.`;
    await failBenchmark(id, reason);
    // See the success-path return below for the rationale behind
    // `startedAt`/`finishedAt` being real epoch timestamps rather than
    // (0, duration).
    const failedStartedAtMs = new Date(dbBenchmark.createdAt).getTime();
    return {
      id: dbBenchmark.id,
      type: dbBenchmark.type,
      status: "failed",
      config: {
        productCount: dbBenchmark.productCount,
        variantsPerProduct: dbBenchmark.variantsPerProduct,
        queryPageSize: dbBenchmark.queryPageSize,
      },
      productTag: dbBenchmark.productTag || undefined,
      startedAt: failedStartedAtMs,
      sync: {
        completed: dbBenchmark.syncCompleted,
        total: dbBenchmark.syncTotal,
        errors: dbBenchmark.syncErrors,
        done: true,
        startedAt: failedStartedAtMs,
        finishedAt: failedStartedAtMs + dbBenchmark.syncDuration,
        concurrency: dbBenchmark.syncAvgConcurrency,
        avgConcurrency: dbBenchmark.syncAvgConcurrency,
        throttles: dbBenchmark.syncThrottles,
      },
      bulk: {
        completed: dbBenchmark.bulkCompleted,
        total: dbBenchmark.bulkTotal,
        status: "FAILED",
        done: true,
        startedAt: failedStartedAtMs,
        finishedAt: failedStartedAtMs + dbBenchmark.bulkDuration,
        error: reason,
        operations: JSON.parse(dbBenchmark.bulkOperations || "[]"),
        userErrors: dbBenchmark.bulkUserErrors,
        userErrorSamples: JSON.parse(dbBenchmark.bulkUserErrorMessages || "[]"),
      },
      timeline: JSON.parse(dbBenchmark.timeline || "[]"),
      done: true,
    };
  }

  // Completed or already failed — return DB data. DB stores `*Duration`
  // as wall-clock ms, not timestamps. Callers downstream (BenchmarkReplay
  // in particular) need real epoch-millis on the `startedAt` /
  // `finishedAt` fields so their relative math lines up with per-op
  // `startedAt` / `finishedAt` (which ARE stored as real epoch
  // timestamps inside `bulkOperations`). Anchor on `createdAt`.
  const dbStartedAtMs = new Date(dbBenchmark.createdAt).getTime();
  return {
    id: dbBenchmark.id,
    type: dbBenchmark.type,
    status: dbBenchmark.status,
    config: {
      productCount: dbBenchmark.productCount,
      variantsPerProduct: dbBenchmark.variantsPerProduct,
      queryPageSize: dbBenchmark.queryPageSize,
    },
    productTag: dbBenchmark.productTag || undefined,
    startedAt: dbStartedAtMs,
    sync: {
      completed: dbBenchmark.syncCompleted,
      total: dbBenchmark.syncTotal,
      errors: dbBenchmark.syncErrors,
      done: true,
      startedAt: dbStartedAtMs,
      finishedAt: dbStartedAtMs + dbBenchmark.syncDuration,
      concurrency: dbBenchmark.syncAvgConcurrency,
      avgConcurrency: dbBenchmark.syncAvgConcurrency,
      throttles: dbBenchmark.syncThrottles,
    },
    bulk: {
      completed: dbBenchmark.bulkCompleted,
      total: dbBenchmark.bulkTotal,
      status: dbBenchmark.bulkStatus,
      done: true,
      startedAt: dbStartedAtMs,
      finishedAt: dbStartedAtMs + dbBenchmark.bulkDuration,
      error: dbBenchmark.bulkError || undefined,
      operations: JSON.parse(dbBenchmark.bulkOperations || "[]"),
      userErrors: dbBenchmark.bulkUserErrors,
      userErrorSamples: JSON.parse(dbBenchmark.bulkUserErrorMessages || "[]"),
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
