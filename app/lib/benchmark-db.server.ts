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

export async function createRunningBenchmark(state: BenchmarkState) {
  return prisma.benchmark.create({
    data: {
      id: state.id,
      status: "running",
      productCount: state.config.productCount,
      variantsPerProduct: state.config.variantsPerProduct,
      syncCompleted: 0,
      syncTotal: state.config.productCount,
      syncErrors: 0,
      syncDuration: 0,
      syncAvgConcurrency: 0,
      syncThrottles: 0,
      bulkCompleted: 0,
      bulkTotal: state.config.productCount,
      bulkStatus: "PREPARING",
      bulkDuration: 0,
      bulkOperationCount: 0,
      bulkOperations: "[]",
      timeline: "[]",
      winner: "pending",
      speedup: 0,
    },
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

  const winner =
    syncDuration > 0 && bulkDuration > 0
      ? syncDuration <= bulkDuration
        ? "sync"
        : "bulk"
      : "unknown";

  const speedup =
    syncDuration > 0 && bulkDuration > 0
      ? winner === "bulk"
        ? syncDuration / bulkDuration
        : bulkDuration / syncDuration
      : 0;

  return prisma.benchmark.update({
    where: { id: state.id },
    data: {
      status: "completed",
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
      timeline: JSON.stringify(state.timeline),
      winner,
      speedup: Math.round(speedup * 100) / 100,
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

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** List all benchmarks, newest first. */
export async function listBenchmarks() {
  return prisma.benchmark.findMany({
    orderBy: { createdAt: "desc" },
  });
}

/** Get a single benchmark by ID. */
export async function getBenchmarkById(id: string) {
  return prisma.benchmark.findUnique({ where: { id } });
}

/** Find any currently running benchmark. */
export async function getRunningBenchmark() {
  return prisma.benchmark.findFirst({
    where: { status: "running" },
    orderBy: { createdAt: "desc" },
  });
}

/** Delete a benchmark by ID. */
export async function deleteBenchmark(id: string) {
  return prisma.benchmark.delete({ where: { id } });
}
