/**
 * Server-side benchmark state management and runners.
 *
 * Uses a globalThis-attached Map to survive Vite HMR in development.
 * Both sync and bulk runners update shared state; the poll route reads it.
 */

import {
  PRODUCT_CREATE,
  PRODUCT_CREATE_BULK_MUTATION,
  STAGED_UPLOADS_CREATE,
  BULK_OPERATION_RUN_MUTATION,
  BULK_OPERATION_POLL,
  BULK_OPERATIONS_POLL,
  BULK_OPERATIONS_LIST,
  BULK_OPERATION_CANCEL,
} from "./graphql/mutations";
import type { ProductCreateInput } from "./product-generator";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TimelinePoint {
  /** Milliseconds since benchmark start */
  timestamp: number;
  syncCompleted: number;
  bulkCompleted: number;
  /** Per-operation completed counts */
  bulkOps?: number[];
}

export interface BulkSubOperation {
  index: number;
  operationId?: string;
  status: string;
  completed: number;
  total: number;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Shopify's createdAt timestamp for this operation */
  shopifyCreatedAt?: string;
  /** Shopify's completedAt timestamp for this operation */
  shopifyCompletedAt?: string;
}

export interface BenchmarkState {
  id: string;
  config: { productCount: number; variantsPerProduct: number };
  startedAt: number;
  saved?: boolean;
  sync: {
    completed: number;
    total: number;
    errors: number;
    done: boolean;
    startedAt: number;
    finishedAt?: number;
    concurrency: number;
    avgConcurrency: number;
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
    operations: BulkSubOperation[];
  };
  timeline: TimelinePoint[];
}

// Admin GraphQL client type — kept loose to avoid coupling to internal types
type AdminGraphQL = {
  graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;
};

// ---------------------------------------------------------------------------
// State Store (survives Vite HMR via globalThis)
// ---------------------------------------------------------------------------

declare global {
  var __benchmarks: Map<string, BenchmarkState> | undefined;
}

function getStore(): Map<string, BenchmarkState> {
  if (!globalThis.__benchmarks) {
    globalThis.__benchmarks = new Map();
  }
  return globalThis.__benchmarks;
}

export function getBenchmark(id: string): BenchmarkState | undefined {
  return getStore().get(id);
}

export function createBenchmark(config: { productCount: number; variantsPerProduct: number }): BenchmarkState {
  const id = crypto.randomUUID();
  const now = Date.now();

  const state: BenchmarkState = {
    id,
    config,
    startedAt: now,
    sync: {
      completed: 0,
      total: config.productCount,
      errors: 0,
      done: false,
      startedAt: now,
      concurrency: 0,
      avgConcurrency: 0,
      throttles: 0,
    },
    bulk: {
      completed: 0,
      total: config.productCount,
      status: "PREPARING",
      done: false,
      startedAt: now,
      operations: [],
    },
    timeline: [],
  };

  getStore().set(id, state);

  // Auto-cleanup after 2 hours
  setTimeout(() => {
    getStore().delete(id);
  }, 2 * 60 * 60 * 1000);

  return state;
}

// ---------------------------------------------------------------------------
// Helper: push a timeline point
// ---------------------------------------------------------------------------

function pushTimeline(state: BenchmarkState) {
  state.timeline.push({
    timestamp: Date.now() - state.startedAt,
    syncCompleted: state.sync.completed,
    bulkCompleted: state.bulk.completed,
    bulkOps: state.bulk.operations.map((op) => op.completed),
  });
}

// ---------------------------------------------------------------------------
// Latency-based Rate Controller
// ---------------------------------------------------------------------------

/**
 * Latency-based rate controller. Derives concurrency purely from math:
 *
 *   steadyRate  = restoreRate / actualCost   (e.g. 50/10 = 5 req/sec)
 *   concurrency = steadyRate * avgLatency / 1000
 *
 * Example: 5 req/sec * 400ms latency = 2 concurrent requests needed.
 *          5 req/sec * 2000ms latency = 10 concurrent requests needed.
 *
 * The token bucket (waitForBudget) naturally handles burst — when the
 * bucket is full, requests pass through immediately. We do NOT inflate
 * concurrency for burst. The bucket IS the burst mechanism.
 *
 * On throttle: slam bucket to 0, backoff. Concurrency stays the same
 * because the formula doesn't change — waitForBudget blocks new
 * requests until the bucket refills.
 */
class RateController {
  // Bucket state — synced from actual API responses
  private available: number;
  private max: number;
  private restoreRate: number; // pts/sec
  private lastRestore: number;

  // Measured request metrics (exponential moving averages)
  private avgLatencyMs = 0;
  private avgCost = 10;
  private sampleCount = 0;
  private totalThrottles = 0;

  constructor(max = 1000, restoreRate = 50) {
    this.max = max;
    this.restoreRate = restoreRate;
    this.available = max;
    this.lastRestore = Date.now();
  }

  private restore() {
    const now = Date.now();
    const elapsed = (now - this.lastRestore) / 1000;
    this.available = Math.min(this.max, this.available + elapsed * this.restoreRate);
    this.lastRestore = now;
  }

  // Serialized budget queue — prevents concurrent callers from
  // all reading the same `available` and over-spending.
  private budgetQueue: Promise<void> = Promise.resolve();

  /**
   * Block until the bucket has enough points for one request.
   * Callers are serialized through a promise chain so only one
   * can check-and-decrement at a time — no double-spending.
   */
  waitForBudget(cost: number): Promise<void> {
    this.budgetQueue = this.budgetQueue.then(() => this._waitForBudgetInner(cost));
    return this.budgetQueue;
  }

  private async _waitForBudgetInner(cost: number): Promise<void> {
    while (true) {
      this.restore();
      if (this.available >= cost) {
        this.available -= cost;
        return;
      }
      const deficit = cost - this.available;
      const waitMs = Math.max(50, (deficit / this.restoreRate) * 1000);
      await sleep(waitMs);
    }
  }

  /** Record a completed request's latency and actual cost from API response. */
  recordSuccess(latencyMs: number, actualCost?: number) {
    this.sampleCount++;
    const alpha = this.sampleCount <= 5 ? 0.5 : 0.2;
    this.avgLatencyMs = this.avgLatencyMs === 0
      ? latencyMs
      : this.avgLatencyMs * (1 - alpha) + latencyMs * alpha;
    if (actualCost !== undefined && actualCost > 0) {
      this.avgCost = this.avgCost * (1 - alpha) + actualCost * alpha;
    }
  }

  /** Sync bucket from the actual API response — this is the source of truth. */
  updateFromResponse(throttleStatus: {
    currentlyAvailable?: number;
    restoreRate?: number;
    maximumAvailable?: number;
  }) {
    if (throttleStatus.currentlyAvailable !== undefined) {
      this.available = throttleStatus.currentlyAvailable;
      this.lastRestore = Date.now();
    }
    if (throttleStatus.restoreRate !== undefined) {
      this.restoreRate = throttleStatus.restoreRate;
    }
    if (throttleStatus.maximumAvailable !== undefined) {
      this.max = throttleStatus.maximumAvailable;
    }
  }

  recordThrottle() {
    this.totalThrottles++;
    this.available = 0;
    this.lastRestore = Date.now();
  }

  /**
   * How many concurrent requests do we need to sustain the max throughput?
   *
   * concurrency = steadyRate * avgLatency / 1000
   *
   * BUT: if we set concurrency too high, our own queueing inflates latency,
   * which justifies even higher concurrency (feedback loop). So we cap at
   * 3x the steady-state rate. For 50 pts/sec and 10 pts/mutation = 5 req/sec,
   * that means max 15 concurrent — plenty to absorb latency variance without
   * causing congestion.
   */
  getTargetConcurrency(): number {
    if (this.avgLatencyMs === 0) return 3; // no data yet — start small

    const steadyRate = this.restoreRate / this.avgCost; // req/sec
    const needed = steadyRate * (this.avgLatencyMs / 1000);
    const maxConcurrency = Math.ceil(steadyRate * 3); // prevent feedback loop
    return Math.max(1, Math.min(maxConcurrency, Math.round(needed)));
  }

  getTotalThrottles() { return this.totalThrottles; }
  getAvailable(): number { this.restore(); return this.available; }
  getAvgLatency(): number { return this.avgLatencyMs; }
  getAvgCost(): number { return this.avgCost; }
  getSteadyRate(): number { return this.restoreRate / this.avgCost; }
}

// ---------------------------------------------------------------------------
// Sync Benchmark Runner — latency-derived concurrency
// ---------------------------------------------------------------------------

/**
 * Strategy:
 * - Measure actual request latency and cost from API responses
 * - Derive concurrency = targetRate * avgLatency / 1000
 * - Burst phase uses bucket surplus to temporarily go faster
 * - On throttle: always retry with exponential backoff
 * - Non-throttle errors: retry up to 3 times, then count as error
 */
export async function runSyncBenchmark(
  admin: AdminGraphQL,
  benchmarkId: string,
  products: ProductCreateInput[],
) {
  const state = getBenchmark(benchmarkId);
  if (!state) return;

  const controller = new RateController();
  let concurrency = 3; // conservative start — will adjust after first few responses

  state.sync.concurrency = concurrency;
  console.log(`[sync] Starting with ${products.length} products, initial concurrency=${concurrency}`);

  const operations: Array<() => Promise<void>> = products.map((product) => {
    return async () => {
      let attempt = 0;

      while (true) {
        const currentState = getBenchmark(benchmarkId);
        if (!currentState) return;

        await controller.waitForBudget(controller.getAvgCost());

        const requestStart = Date.now();
        try {
          const response = await admin.graphql(PRODUCT_CREATE, {
            variables: { product },
          });
          const latencyMs = Date.now() - requestStart;

          const json: any = await response.json();

          // Sync rate limiter with actual API state
          const throttleStatus = json?.extensions?.cost?.throttleStatus;
          if (throttleStatus) {
            controller.updateFromResponse(throttleStatus);
          }
          const actualCost = json?.extensions?.cost?.actualQueryCost;
          controller.recordSuccess(latencyMs, actualCost);

          const userErrors = json?.data?.productCreate?.userErrors;
          if (userErrors && userErrors.length > 0) {
            const isThrottled = userErrors.some(
              (e: { message: string }) =>
                e.message.toLowerCase().includes("throttl"),
            );
            if (isThrottled) {
              controller.recordThrottle();
              currentState.sync.throttles++;
              attempt++;
              const backoff = Math.min(2000 * Math.pow(1.5, attempt - 1), 15000);
              console.log(`[sync] Throttled (attempt ${attempt}), backoff ${(backoff / 1000).toFixed(1)}s`);
              await sleep(backoff);
              continue;
            }
            // Non-throttle user error — retry up to 3 times (could be transient)
            attempt++;
            if (attempt <= 3) {
              console.log(`[sync] User error (attempt ${attempt}/3): ${userErrors[0]?.message}`);
              await sleep(1000 * attempt);
              continue;
            }
            console.log(`[sync] Giving up after ${attempt} attempts: ${userErrors[0]?.message}`);
            currentState.sync.errors++;
            currentState.sync.completed++;
            pushTimeline(currentState);
            return;
          }

          currentState.sync.completed++;
          pushTimeline(currentState);
          return;
        } catch (error: any) {
          const isThrottled =
            error.message?.includes("Throttled") ||
            error.response?.status === 429;

          if (isThrottled) {
            controller.recordThrottle();
            const s = getBenchmark(benchmarkId);
            if (s) s.sync.throttles++;
            attempt++;
            const backoff = Math.min(2000 * Math.pow(1.5, attempt - 1), 15000);
            await sleep(backoff);
            continue;
          }

          // Non-throttle exception — retry up to 3 times
          attempt++;
          if (attempt <= 3) {
            console.log(`[sync] Exception (attempt ${attempt}/3): ${error.message}`);
            await sleep(1000 * attempt);
            continue;
          }

          console.log(`[sync] Giving up after ${attempt} attempts: ${error.message}`);
          const s = getBenchmark(benchmarkId);
          if (s) {
            s.sync.errors++;
            s.sync.completed++;
            pushTimeline(s);
          }
          return;
        }
      }
    };
  });

  // Concurrent executor — re-derives concurrency from measured latency
  const executing = new Set<Promise<void>>();
  let opIndex = 0;
  let lastLog = Date.now();
  let concurrencySamples = 0;
  let concurrencySum = 0;

  while (opIndex < operations.length || executing.size > 0) {
    // Recalculate concurrency purely from the math:
    // concurrency = steadyRate * avgLatency / 1000
    // waitForBudget handles the actual rate limiting — concurrency just
    // controls how many requests are queued up waiting for budget.
    const newTarget = controller.getTargetConcurrency();

    if (newTarget !== concurrency) {
      const old = concurrency;
      concurrency = newTarget;
      const s = getBenchmark(benchmarkId);
      if (s) s.sync.concurrency = concurrency;
      concurrencySamples++;
      concurrencySum += concurrency;
      if (Date.now() - lastLog > 2000) {
        console.log(
          `[sync] Concurrency: ${old} → ${concurrency} ` +
          `(latency=${controller.getAvgLatency().toFixed(0)}ms, ` +
          `cost=${controller.getAvgCost().toFixed(1)}, ` +
          `steady=${controller.getSteadyRate().toFixed(1)}/s, ` +
          `bucket=${controller.getAvailable().toFixed(0)})`
        );
        lastLog = Date.now();
      }
    }

    // Fill up to concurrency limit
    while (executing.size < concurrency && opIndex < operations.length) {
      const op = operations[opIndex++]!;
      const promise = op().then(
        () => { executing.delete(promise); },
        () => { executing.delete(promise); },
      );
      executing.add(promise);
    }

    if (executing.size > 0) {
      await Promise.race(executing);
    }
  }

  const finalState = getBenchmark(benchmarkId);
  if (finalState) {
    finalState.sync.done = true;
    finalState.sync.finishedAt = Date.now();
    finalState.sync.avgConcurrency = concurrencySamples > 0
      ? Math.round((concurrencySum / concurrencySamples) * 10) / 10
      : concurrency;
    const duration = (finalState.sync.finishedAt - finalState.sync.startedAt) / 1000;
    console.log(
      `[sync] Done: ${finalState.sync.completed}/${products.length} created, ` +
      `${finalState.sync.errors} errors, ${finalState.sync.throttles} throttles, ` +
      `${duration.toFixed(1)}s (${(finalState.sync.completed / duration).toFixed(1)} products/s)`
    );
    pushTimeline(finalState);
  }
}

// ---------------------------------------------------------------------------
// Bulk Benchmark — 5 concurrent operations
// ---------------------------------------------------------------------------

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELED", "EXPIRED"]);

/**
 * Submit a single bulk operation chunk: staged upload → bulkOperationRunMutation.
 * Returns the operation ID if successful, null if failed.
 */
async function submitOneChunk(
  admin: AdminGraphQL,
  chunkIndex: number,
  jsonlChunk: string,
): Promise<string | null> {
  const label = `[bulk #${chunkIndex}]`;

  // Step 1: Staged upload
  const uploadResponse = await admin.graphql(STAGED_UPLOADS_CREATE, {
    variables: {
      input: [{
        resource: "BULK_MUTATION_VARIABLES",
        filename: `benchmark-chunk-${chunkIndex}.jsonl`,
        mimeType: "text/jsonl",
        httpMethod: "POST",
      }],
    },
  });

  const uploadJson: any = await uploadResponse.json();
  const targets = uploadJson?.data?.stagedUploadsCreate?.stagedTargets;
  const uploadErrors = uploadJson?.data?.stagedUploadsCreate?.userErrors;

  if (uploadErrors?.length > 0 || !targets?.length) {
    const msg = uploadErrors?.map((e: any) => e.message).join(", ") || "No staged upload target";
    console.error(`${label} stagedUploadsCreate failed: ${msg}`);
    return null;
  }

  const target = targets[0];
  const keyParam = target.parameters.find((p: any) => p.name === "key");
  if (!keyParam) {
    console.error(`${label} No 'key' parameter in staged upload response`);
    return null;
  }

  // Step 2: Upload JSONL to staged URL
  console.log(`${label} Uploading JSONL (${(jsonlChunk.length / 1024).toFixed(0)} KB)...`);
  const formData = new FormData();
  for (const param of target.parameters) {
    formData.append(param.name, param.value);
  }
  formData.append("file", new Blob([jsonlChunk], { type: "text/jsonl" }), `benchmark-chunk-${chunkIndex}.jsonl`);

  const uploadResult = await fetch(target.url, { method: "POST", body: formData });
  if (!uploadResult.ok) {
    console.error(`${label} Upload failed: ${uploadResult.status}`);
    return null;
  }

  // Step 3: Start bulk mutation
  const bulkResponse = await admin.graphql(BULK_OPERATION_RUN_MUTATION, {
    variables: {
      mutation: PRODUCT_CREATE_BULK_MUTATION,
      stagedUploadPath: keyParam.value,
    },
  });

  const bulkJson: any = await bulkResponse.json();
  const bulkOp = bulkJson?.data?.bulkOperationRunMutation?.bulkOperation;
  const bulkErrors = bulkJson?.data?.bulkOperationRunMutation?.userErrors;

  if (bulkErrors?.length > 0 || !bulkOp) {
    const msg = bulkErrors?.map((e: any) => e.message).join(", ") || "Failed to start";
    console.error(`${label} bulkOperationRunMutation failed: ${msg}`);
    return null;
  }

  console.log(`${label} Created: ${bulkOp.id} status=${bulkOp.status}`);
  return bulkOp.id;
}

/**
 * Submit up to 5 concurrent bulk operations, one per JSONL chunk.
 * Cancels any existing operations first. Waits for all to reach RUNNING.
 * Returns true if at least one operation was successfully submitted.
 */
export async function submitBulkBenchmarks(
  admin: AdminGraphQL,
  benchmarkId: string,
  jsonlChunks: string[],
  chunkSizes: number[],
): Promise<boolean> {
  const state = getBenchmark(benchmarkId);
  if (!state) return false;

  try {
    // Step 0: Cancel ALL non-terminal bulk operations
    state.bulk.status = "CANCELING_PREVIOUS";
    console.log("[bulk] Checking for existing bulk operations...");
    try {
      const listResp = await admin.graphql(BULK_OPERATIONS_LIST);
      const listJson: any = await listResp.json();
      const existingOps = listJson?.data?.bulkOperations?.nodes ?? [];
      const activeOps = existingOps.filter((op: any) => !TERMINAL_STATUSES.has(op.status));

      if (activeOps.length > 0) {
        console.log(`[bulk] Found ${activeOps.length} active operation(s), canceling...`);
        for (const op of activeOps) {
          console.log(`[bulk] Canceling ${op.id} (${op.status})`);
          await admin.graphql(BULK_OPERATION_CANCEL, { variables: { id: op.id } });
        }
        // Wait for all to reach terminal state
        for (let attempt = 0; attempt < 30; attempt++) {
          await sleep(1000);
          const checkResp = await admin.graphql(BULK_OPERATIONS_LIST);
          const checkJson: any = await checkResp.json();
          const checkOps = checkJson?.data?.bulkOperations?.nodes ?? [];
          const stillActive = checkOps.filter((op: any) => !TERMINAL_STATUSES.has(op.status));
          if (stillActive.length === 0) break;
        }
      }
    } catch (err) {
      console.warn("[bulk] Failed to check/cancel existing:", err);
    }

    // Initialize sub-operations
    const now = Date.now();
    state.bulk.operations = jsonlChunks.map((_, i) => ({
      index: i,
      status: "PREPARING",
      completed: 0,
      total: chunkSizes[i]!,
      startedAt: now,
    }));

    // Step 1: Submit all chunks sequentially (each needs its own staged upload)
    state.bulk.status = "UPLOADING";
    pushTimeline(state);

    let successCount = 0;
    for (let i = 0; i < jsonlChunks.length; i++) {
      const subOp = state.bulk.operations[i]!;
      subOp.status = "UPLOADING";
      try {
        const operationId = await submitOneChunk(admin, i, jsonlChunks[i]!);
        if (operationId) {
          subOp.operationId = operationId;
          subOp.status = "CREATED";
          successCount++;
        } else {
          subOp.status = "FAILED";
          subOp.error = "Failed to submit";
          subOp.finishedAt = Date.now();
        }
      } catch (err) {
        subOp.status = "FAILED";
        subOp.error = err instanceof Error ? err.message : String(err);
        subOp.finishedAt = Date.now();
        console.error(`[bulk #${i}] Submit threw:`, err);
      }
    }

    if (successCount === 0) {
      state.bulk.status = "FAILED";
      state.bulk.error = "All bulk operations failed to submit";
      state.bulk.done = true;
      state.bulk.finishedAt = Date.now();
      return false;
    }

    console.log(`[bulk] ${successCount}/${jsonlChunks.length} operations submitted`);

    // Step 2: Wait for all submitted ops to reach RUNNING
    state.bulk.status = "STARTING";
    pushTimeline(state);

    const activeOps = state.bulk.operations.filter((op) => op.operationId);
    for (let attempt = 0; attempt < 60; attempt++) {
      await sleep(1000);
      const pending = activeOps.filter((op) => op.status !== "RUNNING" && !TERMINAL_STATUSES.has(op.status));
      if (pending.length === 0) break;

      try {
        const pendingIds = pending.map((op) => op.operationId!.replace("gid://shopify/BulkOperation/", ""));
        const idsQuery = pendingIds.map((id) => `id:${id}`).join(" OR ");
        const resp = await admin.graphql(BULK_OPERATIONS_POLL, { variables: { ids: idsQuery } });
        const json: any = await resp.json();
        const nodes: any[] = json?.data?.bulkOperations?.nodes ?? [];
        const nodeMap = new Map<string, any>();
        for (const node of nodes) {
          if (node?.id) nodeMap.set(node.id, node);
        }

        for (const subOp of pending) {
          const op = nodeMap.get(subOp.operationId!);
          if (op) {
            subOp.status = op.status;
            if (TERMINAL_STATUSES.has(op.status) && op.status !== "COMPLETED") {
              subOp.error = `${op.status}${op.errorCode ? ` (${op.errorCode})` : ""}`;
              subOp.finishedAt = Date.now();
            }
          }
        }
      } catch { /* retry */ }
    }

    const runningOps = state.bulk.operations.filter((op) => op.status === "RUNNING");
    console.log(`[bulk] ${runningOps.length}/${jsonlChunks.length} operations now RUNNING`);
    state.bulk.status = runningOps.length > 0 ? "RUNNING" : "FAILED";

    return runningOps.length > 0;
  } catch (error) {
    console.error("[bulk] submitBulkBenchmarks threw:", error);
    state.bulk.status = "FAILED";
    state.bulk.error = error instanceof Error ? error.message : String(error);
    state.bulk.done = true;
    state.bulk.finishedAt = Date.now();
    return false;
  }
}

/**
 * Poll all bulk sub-operations until all reach terminal status.
 * Aggregates completed counts into bulk.completed.
 * Uses rootObjectCount (top-level mutations = products created).
 */
export async function pollBulkBenchmarks(
  admin: AdminGraphQL,
  benchmarkId: string,
) {
  let consecutiveErrors = 0;
  let consecutiveNulls = 0;
  let pollCount = 0;
  const MAX_POLL_TIME_MS = 60 * 60 * 1000; // 1 hour max
  const MAX_CONSECUTIVE_NULLS = 20;
  const pollStartedAt = Date.now();

  while (true) {
    const interval = Math.min(5000 + consecutiveErrors * 5000, 30000);
    await sleep(interval);

    const currentState = getBenchmark(benchmarkId);
    if (!currentState) return;

    // Timeout safety — don't poll forever
    if (Date.now() - pollStartedAt > MAX_POLL_TIME_MS) {
      console.error(`[bulk] Poll timeout after ${MAX_POLL_TIME_MS / 60000} minutes`);
      for (const op of currentState.bulk.operations) {
        if (!TERMINAL_STATUSES.has(op.status)) {
          op.status = "FAILED";
          op.error = "Poll timeout";
          op.finishedAt = Date.now();
        }
      }
      currentState.bulk.done = true;
      currentState.bulk.finishedAt = Date.now();
      currentState.bulk.status = "FAILED";
      currentState.bulk.error = "Poll timeout — operations may have completed on Shopify but polling failed";
      pushTimeline(currentState);
      return;
    }

    const activeOps = currentState.bulk.operations.filter(
      (op) => op.operationId && !TERMINAL_STATUSES.has(op.status),
    );

    if (activeOps.length === 0) {
      // All done
      currentState.bulk.done = true;
      currentState.bulk.finishedAt = Date.now();
      const allCompleted = currentState.bulk.operations.every((op) => op.status === "COMPLETED");
      currentState.bulk.status = allCompleted ? "COMPLETED" : "COMPLETED_WITH_ERRORS";
      if (!allCompleted) {
        const failed = currentState.bulk.operations.filter((op) => op.status !== "COMPLETED");
        currentState.bulk.error = `${failed.length} operation(s) failed`;
      }
      pushTimeline(currentState);
      console.log(`[bulk] All operations finished. Total: ${currentState.bulk.completed}/${currentState.bulk.total}`);
      return;
    }

    try {
      pollCount++;
      let anyUpdated = false;

      // Build ID filter query: "id:123 OR id:456 OR id:789"
      const activeIds = activeOps.map((op) => op.operationId!.replace("gid://shopify/BulkOperation/", ""));
      const idsQuery = activeIds.map((id) => `id:${id}`).join(" OR ");

      const resp = await admin.graphql(BULK_OPERATIONS_POLL, { variables: { ids: idsQuery } });
      const json: any = await resp.json();
      const nodes: any[] = json?.data?.bulkOperations?.nodes ?? [];

      // Build a lookup map by ID
      const nodeMap = new Map<string, any>();
      for (const node of nodes) {
        if (node?.id) nodeMap.set(node.id, node);
      }

      for (const subOp of activeOps) {
        const op = nodeMap.get(subOp.operationId!);

        if (!op) {
          console.warn(`[bulk #${subOp.index}] Not found in poll response for ${subOp.operationId}`);
          continue;
        }

        anyUpdated = true;
        const rootCount = parseInt(op.rootObjectCount || "0", 10);
        subOp.status = op.status;
        subOp.completed = Math.min(rootCount, subOp.total);
        if (op.createdAt) subOp.shopifyCreatedAt = op.createdAt;
        if (op.completedAt) subOp.shopifyCompletedAt = op.completedAt;

        if (TERMINAL_STATUSES.has(op.status)) {
          subOp.finishedAt = Date.now();
          if (op.status === "COMPLETED") {
            subOp.completed = subOp.total;
          } else {
            subOp.error = `${op.status}${op.errorCode ? ` (${op.errorCode})` : ""}`;
          }
          console.log(`[bulk #${subOp.index}] Finished: ${op.status} rootObjects=${rootCount}`);
        }
      }

      if (anyUpdated) {
        consecutiveNulls = 0;
      } else {
        consecutiveNulls++;
        console.warn(`[bulk poll] All ops returned null (${consecutiveNulls}/${MAX_CONSECUTIVE_NULLS})`);
        if (consecutiveNulls >= MAX_CONSECUTIVE_NULLS) {
          console.error(`[bulk] Giving up after ${MAX_CONSECUTIVE_NULLS} consecutive null polls`);
          for (const op of currentState.bulk.operations) {
            if (!TERMINAL_STATUSES.has(op.status)) {
              op.status = "FAILED";
              op.error = "Lost contact with operation";
              op.finishedAt = Date.now();
            }
          }
          currentState.bulk.done = true;
          currentState.bulk.finishedAt = Date.now();
          currentState.bulk.status = "FAILED";
          currentState.bulk.error = "Lost contact with bulk operations — they may have completed on Shopify";
          pushTimeline(currentState);
          return;
        }
      }

      // Aggregate
      currentState.bulk.completed = currentState.bulk.operations.reduce((sum, op) => sum + op.completed, 0);
      const anyRunning = currentState.bulk.operations.some((op) => op.status === "RUNNING");
      currentState.bulk.status = anyRunning ? "RUNNING" : currentState.bulk.operations.every((op) => TERMINAL_STATUSES.has(op.status)) ? "COMPLETED" : "RUNNING";
      pushTimeline(currentState);
      consecutiveErrors = 0;

      if (pollCount % 3 === 1) {
        console.log(
          `[bulk poll #${pollCount}] products=${currentState.bulk.completed}/${currentState.bulk.total} ` +
          `active=${activeOps.length} ops=[${currentState.bulk.operations.map((o) => `${o.status}:${o.completed}/${o.total}`).join(", ")}]`
        );
      }
    } catch (error: any) {
      consecutiveErrors++;
      console.warn(`[bulk poll] Error (consecutive: ${consecutiveErrors}):`, error?.message || error);
      if (consecutiveErrors >= 30) {
        console.error(`[bulk] Giving up after ${consecutiveErrors} consecutive errors`);
        currentState.bulk.done = true;
        currentState.bulk.finishedAt = Date.now();
        currentState.bulk.status = "FAILED";
        currentState.bulk.error = `Polling failed after ${consecutiveErrors} consecutive errors: ${error?.message || error}`;
        pushTimeline(currentState);
        return;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
