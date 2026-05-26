/**
 * Background cleanup jobs for the benchmark app.
 *
 * Two flavours:
 *   1. runBenchmarkCleanup(benchmarkId)  — delete products created by a single benchmark.
 *      Uses captured product IDs first, falls back to `tag:bulk-ops-test-<short>` if missing.
 *   2. runNuke()                         — "nuclear" delete-all-products-in-store.
 *      Bulk-queries every product id, then bulk-deletes them.
 *
 * Both are fire-and-forget: the caller awaits nothing, and all progress is
 * persisted to SQLite. The UI polls the DB to show status.
 */

import prisma from "../db.server";
import {
  BULK_OPERATION_RUN_MUTATION,
  BULK_OPERATION_RUN_QUERY,
  BULK_OPERATIONS_POLL,
  PRODUCT_DELETE_BULK_MUTATION,
  STAGED_UPLOADS_CREATE,
} from "./graphql/mutations";
import { SHARED_PRODUCT_TAG } from "./product-generator";
import {
  markCleanupCompleted,
  markCleanupFailed,
  markCleanupPending,
  markCleanupRunning,
} from "./benchmark-db.server";

type AdminGraphQL = {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELED", "EXPIRED"]);
const POLL_INTERVAL_MS = 5000;
const MAX_POLL_MINUTES = 60;

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

/** Upload a JSONL blob via stagedUploadsCreate. Returns the staged path. */
async function stageJsonl(
  admin: AdminGraphQL,
  filename: string,
  jsonl: string,
): Promise<string> {
  const resp = await admin.graphql(STAGED_UPLOADS_CREATE, {
    variables: {
      input: [
        {
          resource: "BULK_MUTATION_VARIABLES",
          filename,
          mimeType: "text/jsonl",
          httpMethod: "POST",
        },
      ],
    },
  });
  const json: any = await resp.json();
  const targets = json?.data?.stagedUploadsCreate?.stagedTargets;
  const errors = json?.data?.stagedUploadsCreate?.userErrors;
  if (errors?.length || !targets?.length) {
    throw new Error(
      errors?.map((e: any) => e.message).join(", ") || "No staged upload target",
    );
  }
  const target = targets[0];
  const keyParam = target.parameters.find((p: any) => p.name === "key");
  if (!keyParam) throw new Error("Staged upload missing 'key' parameter");

  const formData = new FormData();
  for (const p of target.parameters) formData.append(p.name, p.value);
  formData.append("file", new Blob([jsonl], { type: "text/jsonl" }), filename);

  const uploadResp = await fetch(target.url, { method: "POST", body: formData });
  if (!uploadResp.ok) {
    throw new Error(`Staged upload failed (${uploadResp.status})`);
  }
  return keyParam.value as string;
}

/** Kick off a `bulkOperationRunMutation` call for productDelete. Returns the op id. */
async function startBulkProductDelete(
  admin: AdminGraphQL,
  stagedPath: string,
): Promise<string> {
  const resp = await admin.graphql(BULK_OPERATION_RUN_MUTATION, {
    variables: {
      mutation: PRODUCT_DELETE_BULK_MUTATION,
      stagedUploadPath: stagedPath,
    },
  });
  const json: any = await resp.json();
  const op = json?.data?.bulkOperationRunMutation?.bulkOperation;
  const errors = json?.data?.bulkOperationRunMutation?.userErrors;
  if (errors?.length || !op?.id) {
    throw new Error(
      errors?.map((e: any) => e.message).join(", ") || "Failed to start bulk delete",
    );
  }
  return op.id as string;
}

/**
 * Poll a single bulk op until terminal. Returns the final node.
 *
 * `onProgress` fires on every poll where we get a non-terminal node. Useful
 * for streaming live counts (e.g. `objectCount` during a bulk delete) back to
 * the UI via the DB. Errors from the callback are swallowed — progress
 * reporting should never break the poll loop.
 */
async function pollBulkOperation(
  admin: AdminGraphQL,
  operationId: string,
  onProgress?: (node: { status: string; rootObjectCount?: string; objectCount?: string }) => void | Promise<void>,
): Promise<{ status: string; url?: string; errorCode?: string; rootObjectCount?: string; objectCount?: string }> {
  const idOnly = operationId.replace("gid://shopify/BulkOperation/", "");
  const deadline = Date.now() + MAX_POLL_MINUTES * 60 * 1000;
  let consecutiveErrors = 0;

  while (Date.now() <= deadline) {
    await sleep(POLL_INTERVAL_MS);
    try {
      const resp = await admin.graphql(BULK_OPERATIONS_POLL, {
        variables: { ids: `id:${idOnly}` },
      });
      const json: any = await resp.json();
      const node = json?.data?.bulkOperations?.nodes?.[0];
      if (!node) {
        consecutiveErrors++;
        if (consecutiveErrors >= 20) throw new Error("Bulk operation not found after repeated polls");
        continue;
      }
      consecutiveErrors = 0;
      if (TERMINAL_STATUSES.has(node.status)) return node;
      if (onProgress) {
        try {
          await onProgress(node);
        } catch (err) {
          console.warn("[cleanup] onProgress callback threw:", err);
        }
      }
    } catch (err) {
      consecutiveErrors++;
      if (consecutiveErrors >= 30) throw err;
    }
  }

  throw new Error(`Poll timeout after ${MAX_POLL_MINUTES} minutes`);
}

/**
 * Submit N concurrent bulk productDelete operations covering the supplied
 * product IDs and wait for all of them to reach a terminal state.
 *
 * This mirrors the concurrent-ops strategy used for creation: splitting into
 * multiple bulk ops gets us more parallel workers inside Shopify's bulk-ops
 * pool (up to 5 concurrent mutation ops per shop+app), which can cut
 * delete time significantly on large stores.
 *
 * `onProgress` is called whenever *any* op advances; the `running` value is
 * the sum of `rootObjectCount` across all ops, so it's directly usable as
 * "deleted so far".
 *
 * Returns per-op results (status + final count + result url).
 */
/**
 * Stage a JSONL of `{ input: { id } }` lines, kick off a single
 * `bulkOperationRunMutation` for `productDelete`, then poll until terminal.
 *
 * Shopify caps each shop+app at one running bulk mutation at a time, so
 * splitting the work into parallel chunks just produces "already in
 * progress" userErrors. A single bulk op handles arbitrarily large id
 * lists server-side anyway — Shopify processes them in parallel internally.
 */
async function runBulkDelete(
  admin: AdminGraphQL,
  ids: string[],
  label: string,
  onOperationId?: (opId: string) => void | Promise<void>,
  onProgress?: (running: number) => void | Promise<void>,
): Promise<{ opId: string; status: string; resultUrl?: string; totalDeleted: number }> {
  console.log(`${label} Deleting ${ids.length} products in a single bulk op`);

  const jsonl = ids.map((id) => JSON.stringify({ input: { id } })).join("\n");
  const stagedPath = await stageJsonl(admin, `${label}-delete.jsonl`, jsonl);
  const opId = await startBulkProductDelete(admin, stagedPath);
  console.log(`${label} started op ${opId} (${ids.length} ids)`);
  if (onOperationId) await onOperationId(opId);

  let running = 0;
  const terminal = await pollBulkOperation(admin, opId, async (node) => {
    const n = node.rootObjectCount ? parseInt(node.rootObjectCount, 10) : 0;
    if (Number.isFinite(n) && n >= 0) running = n;
    if (onProgress) await onProgress(running);
  });

  // Prefer the result-file count over rootObjectCount — the result file
  // reflects rows that produced a `deletedProductId`, so a row Shopify
  // marked as a userError won't be counted.
  let totalDeleted = running;
  if (terminal.url) {
    totalDeleted = await countDeletionsFromResultUrl(terminal.url);
  } else if (terminal.rootObjectCount) {
    const parsed = parseInt(terminal.rootObjectCount, 10);
    if (Number.isFinite(parsed)) totalDeleted = parsed;
  }

  return { opId, status: terminal.status, resultUrl: terminal.url, totalDeleted };
}

/** Download a JSONL result file and count `deletedProductId` entries. */
async function countDeletionsFromResultUrl(url: string): Promise<number> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return 0;
    const body = await resp.text();
    let count = 0;
    for (const line of body.split("\n")) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed?.data?.productDelete?.deletedProductId) count++;
      } catch {
        // ignore
      }
    }
    return count;
  } catch {
    return 0;
  }
}

/** Download a bulk QUERY result and extract product GIDs. */
async function extractProductIdsFromQueryResult(url: string): Promise<string[]> {
  const resp = await fetch(url);
  if (!resp.ok) return [];
  const body = await resp.text();
  const ids: string[] = [];
  for (const line of body.split("\n")) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      const id = parsed?.id as string | undefined;
      if (typeof id === "string" && id.startsWith("gid://shopify/Product/")) ids.push(id);
    } catch {
      // ignore
    }
  }
  return ids;
}

/** Cancel any non-terminal bulk operations so we can queue our own. */
async function cancelActiveBulkOps(admin: AdminGraphQL): Promise<void> {
  const { BULK_OPERATIONS_LIST, BULK_OPERATION_CANCEL } = await import("./graphql/mutations");
  try {
    const resp = await admin.graphql(BULK_OPERATIONS_LIST);
    const json: any = await resp.json();
    const ops = json?.data?.bulkOperations?.nodes ?? [];
    const active = ops.filter((op: any) => !TERMINAL_STATUSES.has(op.status));
    for (const op of active) {
      try {
        await admin.graphql(BULK_OPERATION_CANCEL, { variables: { id: op.id } });
      } catch {
        // best effort
      }
    }
    // Wait a bit for them to reach terminal
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const check = await admin.graphql(BULK_OPERATIONS_LIST);
      const cj: any = await check.json();
      const stillActive = (cj?.data?.bulkOperations?.nodes ?? []).filter(
        (op: any) => !TERMINAL_STATUSES.has(op.status),
      );
      if (stillActive.length === 0) break;
    }
  } catch (err) {
    console.warn("[cleanup] Failed to cancel active ops:", err);
  }
}

// ---------------------------------------------------------------------------
// Per-benchmark cleanup
// ---------------------------------------------------------------------------

/**
 * Run a bulk query for `tag:<tag>` and return every matching product GID.
 *
 * The benchmark generator stamps every product it creates (sync AND bulk)
 * with the run-specific tag in `productTag`, so this query is the
 * authoritative index of "products this benchmark made" — it doesn't rely
 * on any IDs we may or may not have captured during the run.
 */
async function queryProductIdsByTag(
  admin: AdminGraphQL,
  tag: string,
): Promise<string[]> {
  const query = `
    {
      products(query: "tag:${tag}") {
        edges { node { id } }
      }
    }
  `;
  const startResp = await admin.graphql(BULK_OPERATION_RUN_QUERY, {
    variables: { query },
  });
  const startJson: any = await startResp.json();
  const op = startJson?.data?.bulkOperationRunQuery?.bulkOperation;
  const errors = startJson?.data?.bulkOperationRunQuery?.userErrors;
  if (errors?.length || !op?.id) {
    throw new Error(
      errors?.map((e: any) => e.message).join(", ") || "Failed to start tag query",
    );
  }
  const finalNode = await pollBulkOperation(admin, op.id);
  if (finalNode.status !== "COMPLETED") {
    throw new Error(`Tag query ended in status ${finalNode.status}`);
  }
  if (!finalNode.url) return [];
  return extractProductIdsFromQueryResult(finalNode.url);
}

/**
 * Resolve the product IDs to delete for a benchmark.
 *
 * The benchmark generator tags every created product with `productTag`
 * (a per-run tag like `bulk-ops-test-abc12345`). That tag is the authoritative
 * index of what the run created — captured IDs (`syncProductIds`,
 * `bulkProductIds`) are at best a subset:
 *
 *  - The sync path captures every successful response inline, so its list
 *    is complete iff the run completed.
 *  - The bulk path only captures IDs by reading Shopify's result JSONL,
 *    which is only written when an op reaches `COMPLETED`. Cancelled,
 *    failed, or in-flight ops won't have ANY captured ids even though they
 *    may have created thousands of products server-side.
 *
 * So:
 *   1. If the benchmark ran to completion AND we have captured IDs,
 *      use them (fast path — skips an extra bulk query roundtrip).
 *   2. Otherwise (cancelled, failed, or no captured IDs at all), run the
 *      tag query and union with whatever we did capture. The tag query is
 *      authoritative; the union with captured IDs is a belt-and-suspenders
 *      safety net in case the bulk-query result is delayed/partial.
 *   3. If somehow there's no tag (very old pre-tagging benchmark), fall
 *      back to whatever we captured and log loudly — there's no way to
 *      cover orphans for those.
 */
async function resolveBenchmarkProductIds(
  admin: AdminGraphQL,
  benchmarkId: string,
): Promise<string[]> {
  const bm = await prisma.benchmark.findUnique({ where: { id: benchmarkId } });
  if (!bm) throw new Error(`Benchmark ${benchmarkId} not found`);

  const sync = JSON.parse(bm.syncProductIds || "[]") as string[];
  const bulk = JSON.parse(bm.bulkProductIds || "[]") as string[];
  const captured = Array.from(new Set([...sync, ...bulk])).filter(Boolean);
  const tag = bm.productTag;
  const ranToCompletion = bm.status === "completed";

  if (ranToCompletion && captured.length > 0) {
    console.log(
      `[cleanup ${benchmarkId}] Using ${captured.length} captured IDs ` +
        `(status=completed, fast path)`,
    );
    return captured;
  }

  if (!tag) {
    // Old benchmarks that pre-date per-run tagging. Best effort with
    // captured IDs only — likely to orphan products from cancelled bulk
    // ops, but there's no other index we can use.
    console.warn(
      `[cleanup ${benchmarkId}] status=${bm.status} but no productTag set ` +
        `— using ${captured.length} captured IDs only (may leave orphans)`,
    );
    return captured;
  }

  console.log(
    `[cleanup ${benchmarkId}] status=${bm.status} — running tag query for ` +
      `"${tag}" (will union with ${captured.length} captured IDs)`,
  );
  const tagIds = await queryProductIdsByTag(admin, tag);
  const unioned = Array.from(new Set([...captured, ...tagIds]));
  console.log(
    `[cleanup ${benchmarkId}] Resolved ${unioned.length} product IDs ` +
      `(${tagIds.length} from tag, ${captured.length} captured, ` +
      `${unioned.length - tagIds.length} captured-only beyond tag query)`,
  );
  return unioned;
}

export async function runBenchmarkCleanup(
  admin: AdminGraphQL,
  benchmarkId: string,
): Promise<void> {
  try {
    await markCleanupPending(benchmarkId);
    const ids = await resolveBenchmarkProductIds(admin, benchmarkId);

    if (ids.length === 0) {
      console.log(`[cleanup ${benchmarkId}] Nothing to delete`);
      await markCleanupCompleted(benchmarkId, 0);
      return;
    }

    const { status, totalDeleted } = await runBulkDelete(
      admin,
      ids,
      `[cleanup ${benchmarkId}]`,
      async (opId) => {
        await markCleanupRunning(benchmarkId, opId);
      },
    );

    if (status !== "COMPLETED") {
      throw new Error(`Cleanup ended with non-COMPLETED status: ${status}`);
    }
    await markCleanupCompleted(benchmarkId, totalDeleted);
    console.log(`[cleanup ${benchmarkId}] Deleted ${totalDeleted} products`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[cleanup ${benchmarkId}] Failed:`, msg);
    try {
      await markCleanupFailed(benchmarkId, msg);
    } catch {
      // best effort
    }
  }
}

// ---------------------------------------------------------------------------
// Nuke: delete EVERY product in the store
// ---------------------------------------------------------------------------

/**
 * Sentinel error used to unwind `runNuke` when the user cancels. It lets
 * the catch block distinguish a user cancellation from a genuine failure.
 */
class NukeCancelledError extends Error {
  constructor(message = "Nuke cancelled by user") {
    super(message);
    this.name = "NukeCancelledError";
  }
}

export async function getCurrentNukeRun() {
  return prisma.nukeRun.findFirst({
    // `cancelling` is still "in progress" from the UI's perspective — we're
    // waiting for Shopify to ACK the cancel and for the run to fully unwind.
    where: { status: { in: ["pending", "querying", "deleting", "cancelling"] } },
    orderBy: { createdAt: "desc" },
  });
}

/** True once the caller has requested cancellation for this run. */
async function isNukeCancelling(runId: string): Promise<boolean> {
  const row = await prisma.nukeRun.findUnique({
    where: { id: runId },
    select: { status: true },
  });
  return row?.status === "cancelling";
}

/**
 * Request cancellation for an in-flight nuke run. Safe to call concurrently
 * with `runNuke` — the worker polls the DB row and exits gracefully when it
 * sees the `cancelling` flag. Non-terminal bulk ops are cancelled on Shopify
 * so we don't keep chewing through the backlog after the user hits Cancel.
 */
export async function cancelNukeRun(
  admin: AdminGraphQL,
  runId: string,
): Promise<void> {
  const run = await prisma.nukeRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error(`Nuke run ${runId} not found`);
  if (!["pending", "querying", "deleting"].includes(run.status)) {
    // Already cancelling, completed, or failed — nothing to do.
    return;
  }

  await prisma.nukeRun.update({
    where: { id: runId },
    data: { status: "cancelling" },
  });

  // Best-effort cancel of any Shopify bulk ops we started. `cancelActiveBulkOps`
  // walks the full list and cancels anything non-terminal, which covers both
  // the query and delete phases.
  cancelActiveBulkOps(admin).catch((err) => {
    console.warn(`[nuke ${runId}] Failed to cancel Shopify ops:`, err);
  });
}

/**
 * Delete a nuke run row by id. Refuses to delete active runs (any
 * non-terminal status); the user must cancel first and let it settle
 * into `cancelled` before cleanup.
 */
export async function deleteNukeRun(id: string): Promise<void> {
  const row = await prisma.nukeRun.findUnique({
    where: { id },
    select: { status: true },
  });
  if (!row) return; // already gone, idempotent
  if (["pending", "querying", "deleting", "cancelling"].includes(row.status)) {
    throw new Error(
      `Cannot delete nuke run ${id} while it is ${row.status}. Cancel it first.`,
    );
  }
  try {
    await prisma.nukeRun.delete({ where: { id } });
  } catch (err) {
    // P2025 = "Record to delete does not exist." If two requests raced
    // past the findUnique check above, the second one lands here when the
    // first has already deleted the row. Treat as idempotent.
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "P2025"
    ) {
      return;
    }
    throw err;
  }
}

export async function listNukeRuns(limit = 20) {
  return prisma.nukeRun.findMany({
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

/**
 * Kick off a store-wide product delete. Returns immediately with the run id;
 * the caller should poll the DB to track progress.
 */
export async function startNuke(admin: AdminGraphQL): Promise<string> {
  const existing = await getCurrentNukeRun();
  if (existing) {
    throw new Error(`Nuke already in progress (run ${existing.id} — ${existing.status})`);
  }
  const run = await prisma.nukeRun.create({ data: { status: "pending" } });
  runNuke(admin, run.id).catch((err) => {
    console.error(`[nuke ${run.id}] Unhandled error:`, err);
  });
  return run.id;
}

async function runNuke(admin: AdminGraphQL, runId: string): Promise<void> {
  const throwIfCancelling = async () => {
    if (await isNukeCancelling(runId)) throw new NukeCancelledError();
  };

  try {
    // Step 1 — bulk query every product id.
    await throwIfCancelling();
    await prisma.nukeRun.update({
      where: { id: runId },
      data: { status: "querying" },
    });

    // Scope the delete to products this app created (stamped with the
    // shared tag). Products the merchant created without the tag are
    // off-limits — the sample app shouldn't ever touch them.
    const query = `
      {
        products(query: "tag:'${SHARED_PRODUCT_TAG}'") {
          edges { node { id } }
        }
      }
    `;
    const startResp = await admin.graphql(BULK_OPERATION_RUN_QUERY, {
      variables: { query },
    });
    const startJson: any = await startResp.json();
    const qop = startJson?.data?.bulkOperationRunQuery?.bulkOperation;
    const qerr = startJson?.data?.bulkOperationRunQuery?.userErrors;
    if (qerr?.length || !qop?.id) {
      throw new Error(
        qerr?.map((e: any) => e.message).join(", ") || "Failed to start product query",
      );
    }
    await prisma.nukeRun.update({
      where: { id: runId },
      data: { queryOperationId: qop.id },
    });

    const queryNode = await pollBulkOperation(admin, qop.id);
    if (queryNode.status !== "COMPLETED") {
      if (queryNode.status === "CANCELED" || (await isNukeCancelling(runId))) {
        throw new NukeCancelledError();
      }
      throw new Error(`Product query ended in status ${queryNode.status}`);
    }
    const ids = queryNode.url
      ? await extractProductIdsFromQueryResult(queryNode.url)
      : [];
    await prisma.nukeRun.update({
      where: { id: runId },
      data: { productCount: ids.length },
    });

    if (ids.length === 0) {
      await prisma.nukeRun.update({
        where: { id: runId },
        data: {
          status: "completed",
          finishedAt: new Date(),
          deletedCount: 0,
        },
      });
      console.log(`[nuke ${runId}] Store already empty`);
      return;
    }

    // Step 2 — bulk delete, potentially split across multiple concurrent
    // ops to use all of Shopify's bulk-mutation worker pool. For bulk
    // mutations `rootObjectCount` = completed mutations = "products deleted
    // so far"; `objectCount` also counts nested response objects and would
    // over-count for our purposes.
    await throwIfCancelling();
    await prisma.nukeRun.update({
      where: { id: runId },
      data: { status: "deleting" },
    });

    const { status, totalDeleted } = await runBulkDelete(
      admin,
      ids,
      `[nuke ${runId}]`,
      async (opId) => {
        await prisma.nukeRun.update({
          where: { id: runId },
          data: { deleteOperationId: opId },
        });
      },
      async (running) => {
        await prisma.nukeRun.update({
          where: { id: runId },
          data: { deletedCount: running },
        });
      },
    );

    if (status !== "COMPLETED") {
      if (status === "CANCELED" || (await isNukeCancelling(runId))) {
        throw new NukeCancelledError();
      }
      throw new Error(`Product delete ended with non-COMPLETED status: ${status}`);
    }
    await prisma.nukeRun.update({
      where: { id: runId },
      data: {
        status: "completed",
        finishedAt: new Date(),
        deletedCount: totalDeleted,
      },
    });

    // The nuke deletes every product tagged `bulk-ops-test`, which covers
    // each mutation test's products too. Mark all unfinished Benchmark
    // rows as cleaned so the per-row "Clean up" button stops showing for
    // tests whose products were just wiped by the nuke. We skip rows
    // already in a terminal cleanup state (completed / pending / running)
    // to avoid clobbering more accurate per-row data.
    const benchmarkUpdate = await prisma.benchmark.updateMany({
      where: {
        type: "mutations",
        cleanupStatus: { in: ["none", "failed"] },
      },
      data: {
        cleanupStatus: "completed",
        cleanupFinishedAt: new Date(),
        cleanupError: null,
      },
    });

    console.log(
      `[nuke ${runId}] Deleted ${totalDeleted}/${ids.length} products; ` +
        `marked ${benchmarkUpdate.count} benchmark row(s) as cleaned`,
    );
  } catch (err) {
    const cancelled = err instanceof NukeCancelledError;
    const msg = err instanceof Error ? err.message : String(err);
    if (cancelled) {
      console.log(`[nuke ${runId}] Cancelled by user`);
      // Capture whatever was deleted before cancellation so the history row
      // reflects reality.
      const latest = await prisma.nukeRun.findUnique({
        where: { id: runId },
        select: { deletedCount: true },
      });
      try {
        await prisma.nukeRun.update({
          where: { id: runId },
          data: {
            status: "cancelled",
            finishedAt: new Date(),
            deletedCount: latest?.deletedCount ?? 0,
          },
        });
      } catch {
        // best effort
      }
      return;
    }
    console.error(`[nuke ${runId}] Failed:`, msg);
    try {
      await prisma.nukeRun.update({
        where: { id: runId },
        data: {
          status: "failed",
          finishedAt: new Date(),
          error: msg,
        },
      });
    } catch {
      // best effort
    }
  }
}
