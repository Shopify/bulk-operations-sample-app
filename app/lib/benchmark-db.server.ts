/**
 * Persist and retrieve benchmark results via Prisma/SQLite.
 *
 * Lifecycle:
 *   1. createRunningBenchmark() — called immediately when a benchmark starts
 *   2. completeBenchmark()      — called when both sync & bulk finish
 *   3. failBenchmark()          — called if the in-memory state is lost (server restart)
 */

import prisma from "../db.server";
import type { BenchmarkState } from "./benchmark.server";

// ---------------------------------------------------------------------------
// Create — save immediately on start with status="running"
// ---------------------------------------------------------------------------

/**
 * Thrown by `createRunningBenchmark` when another run is already in
 * progress. Caller should return 409 Conflict to the user.
 */
export class BenchmarkAlreadyRunningError extends Error {
  constructor(public readonly existing: { id: string; type: string }) {
    super(
      `A ${existing.type} benchmark is already running (id: ${existing.id}).`,
    );
    this.name = "BenchmarkAlreadyRunningError";
  }
}

export async function createRunningBenchmark(state: BenchmarkState) {
  // Wrap the "is another run already going?" check and the insert in a
  // single interactive transaction so two concurrent POSTs can't both
  // sneak through. Without this, two users (or two tabs) hitting Run at
  // the same moment could each see no-running-row during the check and
  // each succeed at the insert — leaving us with two concurrent
  // background runners hammering Shopify at 2x the intended rate, each
  // thinking it owns the show.
  //
  // Prisma's default isolation on SQLite is SERIALIZABLE for interactive
  // transactions (via BEGIN IMMEDIATE under the hood), so the second
  // transaction blocks until the first commits and then sees the newly
  // inserted row. On Postgres we'd want explicit `SERIALIZABLE` isolation
  // for the same guarantee.
  return prisma.$transaction(async (tx) => {
    const existing = await tx.benchmark.findFirst({
      where: { status: "running" },
      orderBy: { createdAt: "desc" },
      select: { id: true, type: true },
    });
    if (existing) {
      throw new BenchmarkAlreadyRunningError(existing);
    }
    return tx.benchmark.create({
      data: {
        id: state.id,
        status: "running",
        type: state.type,
        queryPageSize: state.config.queryPageSize ?? 250,
        productCount: state.config.productCount,
        variantsPerProduct: state.config.variantsPerProduct,
        syncCompleted: 0,
        syncTotal: state.sync.total,
        syncErrors: 0,
        syncDuration: 0,
        syncAvgConcurrency: 0,
        syncThrottles: 0,
        bulkCompleted: 0,
        bulkTotal: state.bulk.total,
        bulkStatus: "PREPARING",
        bulkDuration: 0,
        bulkOperationCount: 0,
        bulkOperations: "[]",
        timeline: "[]",
        winner: "pending",
        speedup: 0,
        autoCleanup: state.autoCleanup,
        productTag: state.productTag,
      },
    });
  });
}

// ---------------------------------------------------------------------------
// Complete — update with full results when done
// ---------------------------------------------------------------------------

/**
 * Compute bulk duration from Shopify's own createdAt/completedAt timestamps
 * on the sub-operations. Falls back to our in-memory timestamps if Shopify
 * timestamps aren't available.
 */
function computeBulkDuration(state: BenchmarkState): number {
  const ops = state.bulk.operations;
  const shopifyCreatedTimes = ops
    .map((op) => op.shopifyCreatedAt ? new Date(op.shopifyCreatedAt).getTime() : 0)
    .filter((t) => t > 0);
  const shopifyCompletedTimes = ops
    .map((op) => op.shopifyCompletedAt ? new Date(op.shopifyCompletedAt).getTime() : 0)
    .filter((t) => t > 0);

  if (shopifyCreatedTimes.length > 0 && shopifyCompletedTimes.length > 0) {
    const earliest = Math.min(...shopifyCreatedTimes);
    const latest = Math.max(...shopifyCompletedTimes);
    return latest - earliest;
  }

  // Fallback to in-memory timestamps
  return state.bulk.finishedAt && state.bulk.startedAt
    ? state.bulk.finishedAt - state.bulk.startedAt
    : 0;
}

export async function completeBenchmark(state: BenchmarkState) {
  const syncDuration =
    state.sync.finishedAt && state.sync.startedAt
      ? state.sync.finishedAt - state.sync.startedAt
      : 0;
  const bulkDuration = computeBulkDuration(state);

  // Only declare a winner when both paths processed comparable work. If
  // one of them aborted mid-way (e.g. sync pagination gave up after 4
  // retries), the timings aren't apples-to-apples and we shouldn't
  // crown a winner based on an incomplete run.
  const maxCount = Math.max(state.sync.completed, state.bulk.completed);
  const minCount = Math.min(state.sync.completed, state.bulk.completed);
  const mismatchRatio = maxCount > 0 ? (maxCount - minCount) / maxCount : 0;
  const MISMATCH_TOLERANCE = 0.05;
  const countsComparable =
    maxCount > 0 && mismatchRatio <= MISMATCH_TOLERANCE &&
    state.sync.completed > 0 && state.bulk.completed > 0;

  const winner =
    countsComparable && syncDuration > 0 && bulkDuration > 0
      ? syncDuration <= bulkDuration
        ? "sync"
        : "bulk"
      : "unknown";

  const speedup =
    countsComparable && syncDuration > 0 && bulkDuration > 0
      ? winner === "bulk"
        ? syncDuration / bulkDuration
        : bulkDuration / syncDuration
      : 0;

  // The list page's status badge must match the detail page's verdict.
  // The detail view's "Incomplete comparison — no winner declared"
  // warning fires whenever the sync and bulk counts differ by more than
  // MISMATCH_TOLERANCE; that's the same signal we use here for
  // `countsComparable`. When that's false it means one side aborted
  // mid-run (most commonly: sync gave up after auth/throttle retries
  // while bulk happily ran to completion on Shopify's side). The run as
  // a whole is a failure, not a clean completion — the timings aren't
  // apples-to-apples and we can't rank the APIs.
  //
  // Before this change the list page rendered these runs with a green
  // "completed" badge and 0.0x speedup, which was misleading because
  // the same run's detail view was showing a big yellow warning. Now
  // they agree: list → red "failed" badge, detail → incomplete-comparison
  // banner, both sourced from the same countsComparable check.
  const status = countsComparable ? "completed" : "failed";

  return prisma.benchmark.update({
    where: { id: state.id },
    data: {
      status,
      syncCompleted: state.sync.completed,
      syncTotal: state.sync.total,
      syncErrors: state.sync.errors,
      syncDuration,
      syncAvgConcurrency: state.sync.avgConcurrency,
      syncThrottles: state.sync.throttles,
      bulkCompleted: state.bulk.completed,
      bulkTotal: state.bulk.total,
      bulkStatus: state.bulk.status,
      bulkDuration,
      bulkError: state.bulk.error ?? null,
      bulkOperationCount: state.bulk.operations.length,
      bulkOperations: JSON.stringify(state.bulk.operations),
      bulkUserErrors: state.bulk.userErrors ?? 0,
      bulkUserErrorMessages: JSON.stringify(state.bulk.userErrorSamples ?? []),
      timeline: JSON.stringify(state.timeline),
      winner,
      speedup: Math.round(speedup * 100) / 100,
      syncProductIds: JSON.stringify(state.sync.createdProductIds),
      bulkProductIds: JSON.stringify(state.bulk.createdProductIds),
    },
  });
}

// ---------------------------------------------------------------------------
// Cleanup status updates
// ---------------------------------------------------------------------------

export async function markCleanupPending(id: string) {
  return prisma.benchmark.update({
    where: { id },
    data: { cleanupStatus: "pending", cleanupError: null },
  });
}

export async function markCleanupRunning(id: string, operationId: string) {
  return prisma.benchmark.update({
    where: { id },
    data: {
      cleanupStatus: "running",
      cleanupStartedAt: new Date(),
      cleanupOperationId: operationId,
      cleanupError: null,
    },
  });
}

export async function markCleanupCompleted(id: string, deletedCount: number) {
  return prisma.benchmark.update({
    where: { id },
    data: {
      cleanupStatus: "completed",
      cleanupFinishedAt: new Date(),
      cleanupDeletedCount: deletedCount,
    },
  });
}

export async function markCleanupFailed(id: string, error: string) {
  return prisma.benchmark.update({
    where: { id },
    data: {
      cleanupStatus: "failed",
      cleanupFinishedAt: new Date(),
      cleanupError: error,
    },
  });
}

// ---------------------------------------------------------------------------
// Fail — mark as failed (e.g. server restarted, in-memory state lost)
// ---------------------------------------------------------------------------

export async function failBenchmark(id: string, error?: string) {
  return prisma.benchmark.update({
    where: { id },
    data: {
      status: "failed",
      bulkError: error ?? "Benchmark interrupted — server may have restarted",
    },
  });
}

/**
 * Bulk-fail every row still marked `running` in the DB. Called once on
 * process boot.
 *
 * Rationale: an in-memory `BenchmarkState` map on `globalThis` can't
 * survive a process restart. If a benchmark was running when the server
 * went down (deploy, crash, machine sleep, `shopify app dev` restart),
 * its DB row is left stranded at `status: "running"` with no in-memory
 * state to drive it forward. Previously we only noticed this lazily, on
 * the next poll of that specific id — which for abandoned runs could
 * be hours later. Now we detect it on the server's very first post-boot
 * action and stamp the failure reason with the boot time so users see
 * an accurate diagnosis the moment they open the app.
 *
 * Returns the list of ids we just failed so callers can log them.
 */
export async function failBenchmarksAtBoot(bootedAt: Date) {
  const orphans = await prisma.benchmark.findMany({
    where: { status: "running" },
    select: { id: true, type: true, createdAt: true },
  });
  if (orphans.length === 0) return [];
  const bootTs = bootedAt.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const reason =
    `Benchmark was running when the server restarted at ${bootTs} — ` +
    `in-memory state was lost and the run can't be resumed.`;
  await prisma.benchmark.updateMany({
    where: { status: "running" },
    data: {
      status: "failed",
      bulkError: reason,
    },
  });
  return orphans.map((o) => o.id);
}

/**
 * Cancel — mark as cancelled-by-user. Distinct from `failBenchmark` so the
 * history page can render a neutral badge (and the summary row "Canceled by
 * user" label) rather than a critical "Failed" one for something the user
 * explicitly asked to stop.
 */
export async function cancelBenchmark(id: string, reason = "Canceled by user") {
  return prisma.benchmark.update({
    where: { id },
    data: {
      status: "cancelled",
      bulkError: reason,
    },
  });
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * List all benchmarks, newest first, with only the columns the history
 * table needs. The big JSON blobs (`timeline`, `bulkOperations`,
 * `syncProductIds`, `bulkProductIds`) can each be hundreds of KB on
 * million-product runs; pulling them into memory + serializing across
 * the wire for every page load makes the History page visibly laggy.
 * The detail page reads a single full row via `getBenchmarkById`.
 */
export async function listBenchmarks() {
  return prisma.benchmark.findMany({
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      createdAt: true,
      status: true,
      type: true,
      productCount: true,
      variantsPerProduct: true,
      queryPageSize: true,
      winner: true,
      speedup: true,
      syncDuration: true,
      syncCompleted: true,
      syncTotal: true,
      bulkDuration: true,
      bulkCompleted: true,
      bulkTotal: true,
      bulkStatus: true,
      bulkError: true,
      autoCleanup: true,
      cleanupStatus: true,
      cleanupDeletedCount: true,
      cleanupError: true,
    },
  });
}

/** Get a single benchmark by ID. */
export async function getBenchmarkById(id: string) {
  return prisma.benchmark.findUnique({ where: { id } });
}

/**
 * List recent mutation benchmarks that wrote products to the store, returning
 * their per-run tag and the run window (createdAt → updatedAt). Drives the
 * "scope" select on the query test page so a user can re-export the catalog
 * they just imported, not the whole store. The query test uses the window as
 * a `created_at:` filter; the tag is retained as a human-readable label.
 *
 * Limited to mutation runs that finished writing something (productTag set,
 * status != failed). Cleanup status isn't filtered here — the caller still
 * verifies the window has live products before showing it (a cleaned-up run
 * has the tag in DB but 0 products in the store).
 */
export async function listMutationBenchmarkTags(limit = 10): Promise<
  Array<{ id: string; productTag: string; createdAt: Date; updatedAt: Date }>
> {
  return prisma.benchmark.findMany({
    where: {
      type: "mutations",
      productTag: { not: "" },
      status: { not: "failed" },
    },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { id: true, productTag: true, createdAt: true, updatedAt: true },
  });
}

/** Find any currently running benchmark. */
export async function getRunningBenchmark() {
  return prisma.benchmark.findFirst({
    where: { status: "running" },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Delete a benchmark by ID. Idempotent: a missing row is treated as a
 * successful no-op so concurrent double-submits don't 500. Returns true
 * if a row was actually deleted, false if it was already gone.
 */
export async function deleteBenchmark(id: string): Promise<boolean> {
  try {
    await prisma.benchmark.delete({ where: { id } });
    return true;
  } catch (err) {
    // Prisma `P2025` = "Record to delete does not exist." Most commonly hit
    // by a fast double-click that fires two delete requests — the second
    // arrives after the first has already removed the row. Idempotent.
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "P2025"
    ) {
      return false;
    }
    throw err;
  }
}
