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
  BULK_OPERATION_RUN_QUERY,
  PRODUCTS_PAGINATED_QUERY,
  PRODUCTS_COUNT_QUERY,
  buildProductsBulkQuery,
} from "./graphql/mutations";
import {
  MAX_BULK_OPS,
  generateProductAt,
  materializeChunk,
  type BenchmarkPlan,
  type ProductCreateInput,
} from "./product-generator";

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
  /** Signed result URL from Shopify (only set once the operation COMPLETES). */
  resultUrl?: string;
  /** True once we've downloaded the result JSONL and extracted product IDs. */
  idsExtracted?: boolean;
  /** Bytes of the JSONL file uploaded for this op (known after upload). */
  uploadBytes?: number;
}

/**
 * Preparation-phase progress: generating + uploading JSONL files before the
 * benchmark clock starts. Exposed to the UI so long waits on huge runs look
 * like real work rather than a hung spinner.
 */
export interface BulkPreparation {
  /** UI-facing stage. Order: idle → generating → uploading → ready. */
  stage: "idle" | "generating" | "uploading" | "ready";
  totalChunks: number;
  /** Number of chunks whose JSONL has been fully generated in memory. */
  generatedChunks: number;
  /** Number of chunks whose staged upload has finished (ready to run). */
  uploadedChunks: number;
  /** Estimated total JSONL bytes we'll ultimately upload. */
  estimatedTotalBytes: number;
  /** Bytes actually uploaded so far. Advances as chunks complete their upload. */
  uploadedBytes: number;
  /** Friendly one-liner for the UI, e.g. "Generating chunk 3 of 18". */
  message?: string;
  startedAt: number;
  finishedAt?: number;
}

export type BenchmarkType = "mutations" | "queries";

export interface BenchmarkState {
  id: string;
  /** Which kind of benchmark this state represents. */
  type: BenchmarkType;
  /** Short tag applied to every product created in this run, e.g. `bulk-ops-test-a1b2c3`. */
  productTag: string;
  /** If true, auto-trigger cleanup once the benchmark completes. */
  autoCleanup: boolean;
  /**
   * Query-only: ISO 8601 `{ start, end }` `created_at:` window the runner
   * filters to. When unset the runner exports every product. Surfaced through
   * the poll endpoint so the progress view can echo the user's selection.
   */
  queryFilterRange?: { start: string; end: string };
  /**
   * Query-only: whether the variants block was included in the field
   * selection. Defaults to true; only meaningful for queries.
   */
  queryIncludeVariants?: boolean;
  /**
   * Set by the cancel endpoint. Background workers (sync runner, bulk poll
   * loop, queue-filler) check this at every safe pause point and exit
   * immediately when true. Separate from `sync.done`/`bulk.done` (which mean
   * "this path finished its work") so we can tell the two states apart.
   */
  cancelled?: boolean;
  config: { productCount: number; variantsPerProduct: number; queryPageSize?: number };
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
    /**
     * Aggregate of every successful response's `actualQueryCost`. Divided
     * by elapsed seconds, this is the points/sec we've been sustaining —
     * the primary rate-limit metric for both mutations and query paths
     * since different requests have very different costs.
     */
    pointsConsumed: number;
    /** Average observed cost per request (ema), in points. */
    avgCost: number;
    /** Restore rate (points/sec) reported by the server. */
    restoreRate: number;
    /** Product GIDs captured from each successful productCreate response. */
    createdProductIds: string[];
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
    /** Product GIDs extracted from the bulk-op JSONL result files, populated after completion. */
    createdProductIds: string[];
    /**
     * Count of JSONL lines whose `productCreate` came back with non-empty
     * `userErrors` (e.g. `Handle has already been taken`). Shopify reports
     * the bulk op as COMPLETED even when individual rows fail validation —
     * this captures the silent loss.
     */
    userErrors: number;
    /**
     * Up to a few representative userError messages, deduplicated. Surfaced
     * in the results UI so users see the actual reason failing rows were
     * rejected.
     */
    userErrorSamples: string[];
    /** Generate/upload progress, visible in the UI before the benchmark starts. */
    preparation: BulkPreparation;
    /** Overall queue position: number of chunks still waiting to start. */
    queuedChunks: number;
  };
  /**
   * Plan for generating and chunking this benchmark's bulk payload. Stored
   * on the state so background workers can materialize chunks on demand
   * without holding all JSONL in memory. Query benchmarks leave this null
   * since they don't stage JSONL — bulk query hands one query to Shopify.
   */
  plan: BenchmarkPlan | null;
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
  var __benchmarksProcessBootedAt: number | undefined;
  var __benchmarksBootSweepPromise: Promise<void> | undefined;
}

function getStore(): Map<string, BenchmarkState> {
  if (!globalThis.__benchmarks) {
    globalThis.__benchmarks = new Map();
  }
  return globalThis.__benchmarks;
}

/**
 * Timestamp of when the current Node process booted. Used to distinguish
 * between "this benchmark row was created after we booted, so its worker
 * should be alive in our map" (= real orphan condition when it's missing)
 * and "this row predates our boot, so of course we have no in-memory state
 * for it" (= the server was restarted under it).
 *
 * Set once, on first import of this module, and preserved across Vite HMR
 * module reloads via `globalThis` so we don't falsely "reboot" every time
 * a source file changes in development.
 */
export function getProcessBootedAt(): number {
  if (globalThis.__benchmarksProcessBootedAt === undefined) {
    globalThis.__benchmarksProcessBootedAt = Date.now();
  }
  return globalThis.__benchmarksProcessBootedAt;
}

/**
 * Kick off a one-time sweep at boot that fails every DB row still marked
 * `running`. Those rows belong to benchmarks that were in flight when the
 * previous process died — their in-memory state is gone, they can't be
 * resumed, and leaving them in `running` forever pollutes the landing
 * page + blocks new runs via our single-benchmark-at-a-time guard.
 *
 * Memoized on `globalThis` so HMR-triggered module re-evaluations don't
 * re-run the sweep. Returns a promise so callers who care can await it
 * (poll/list loaders do, to avoid returning stale data during the first
 * second after boot).
 */
export function runBootSweep(): Promise<void> {
  if (!globalThis.__benchmarksBootSweepPromise) {
    const bootedAt = new Date(getProcessBootedAt());
    globalThis.__benchmarksBootSweepPromise = (async () => {
      try {
        // Lazy-imported to keep this module free of a direct DB dependency
        // at top level (avoids circular-import risk).
        const { failBenchmarksAtBoot } = await import("./benchmark-db.server");
        const orphanIds = await failBenchmarksAtBoot(bootedAt);
        if (orphanIds.length > 0) {
          console.warn(
            `[benchmark] Boot sweep failed ${orphanIds.length} orphaned ` +
              `running row(s) left over from a previous process: ` +
              `${orphanIds.join(", ")}`,
          );
        }
      } catch (err) {
        // Swallow; we'd rather the app boot than crash on a startup write.
        console.error("[benchmark] Boot sweep failed:", err);
      }
    })();
  }
  return globalThis.__benchmarksBootSweepPromise;
}

// Trigger the boot sweep on module load. Safe to run eagerly: it returns
// immediately (doesn't block) and is memoized.
runBootSweep();

export function getBenchmark(id: string): BenchmarkState | undefined {
  return getStore().get(id);
}

/**
 * True if the benchmark was cancelled by the user (or doesn't exist at
 * all). Background workers should call this at every safe pause point and
 * `return` immediately when it's true so cancellation is close to instant.
 */
export function isBenchmarkCancelled(id: string): boolean {
  const state = getStore().get(id);
  return !state || state.cancelled === true;
}

export function createBenchmark(
  config: { productCount: number; variantsPerProduct: number; queryPageSize?: number },
  plan: BenchmarkPlan | null,
  options: { autoCleanup?: boolean; type?: BenchmarkType } = {},
): BenchmarkState {
  const id = crypto.randomUUID();
  const now = Date.now();
  // Short deterministic tag based on the id — used to tag every product for
  // safety-net recovery if we lose the in-memory ID list (crash, legacy data).
  const productTag = `bulk-ops-test-${id.split("-")[0]}`;

  const state: BenchmarkState = {
    id,
    type: options.type ?? "mutations",
    productTag,
    autoCleanup: options.autoCleanup ?? false,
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
      pointsConsumed: 0,
      avgCost: 10,
      restoreRate: 50,
      createdProductIds: [],
    },
    bulk: {
      completed: 0,
      total: config.productCount,
      status: "PREPARING",
      done: false,
      startedAt: now,
      operations: [],
      createdProductIds: [],
      userErrors: 0,
      userErrorSamples: [],
      preparation: {
        stage: "idle",
        totalChunks: plan?.chunks.length ?? 0,
        generatedChunks: 0,
        uploadedChunks: 0,
        estimatedTotalBytes: plan?.estimatedTotalBytes ?? 0,
        uploadedBytes: 0,
        startedAt: now,
      },
      queuedChunks: plan?.chunks.length ?? 0,
    },
    plan,
    timeline: [],
  };

  getStore().set(id, state);

  scheduleEviction(id);

  return state;
}

/**
 * Self-rescheduling eviction for finished benchmarks.
 *
 * A long-running benchmark (large query pagination, multi-hour bulk op on
 * a large store, etc.) must NEVER be evicted from the in-memory store
 * while it's still working — losing its state while the DB row is still
 * `running` causes the poll endpoint to fall into its "missing runner"
 * branch and the UI flips to "Benchmark failed" even though the worker
 * is alive and making progress.
 *
 * Instead of a fire-and-forget timer set at creation, we periodically
 * check whether the benchmark has reached a terminal state (done,
 * cancelled, saved). If so, we evict after a short grace window so the
 * UI has time to settle on the completed view. If not, we reschedule
 * and try again later. Memory stays bounded by "active runs + recently
 * completed," never grows unbounded.
 */
const EVICTION_GRACE_MS = 30 * 60 * 1000; // 30 min after completion
const EVICTION_CHECK_INTERVAL_MS = 15 * 60 * 1000; // re-check every 15 min while running

function scheduleEviction(id: string): void {
  const tick = () => {
    const state = getStore().get(id);
    if (!state) return; // already gone, nothing to do

    const terminal =
      (state.sync.done && state.bulk.done) || state.cancelled === true;

    if (!terminal) {
      // Still working — check again later.
      setTimeout(tick, EVICTION_CHECK_INTERVAL_MS).unref?.();
      return;
    }

    // Terminal. Give the UI a grace window to keep rendering the hot
    // in-memory view, then evict. The DB has the full row by this point
    // so the poll endpoint will fall through to the completed-DB path.
    setTimeout(() => {
      getStore().delete(id);
    }, EVICTION_GRACE_MS).unref?.();
  };

  setTimeout(tick, EVICTION_CHECK_INTERVAL_MS).unref?.();
}

// ---------------------------------------------------------------------------
// Helper: reconcile op timing against Shopify's authoritative timestamps
// ---------------------------------------------------------------------------

/**
 * Threshold above which we warn about a divergence between our locally
 * recorded op.startedAt / op.finishedAt and Shopify's authoritative
 * createdAt / completedAt. A few seconds is expected — round-trip
 * latency between us seeing the mutationRun call return and Shopify
 * stamping `createdAt`, plus the poll interval between Shopify stamping
 * `completedAt` and our poll noticing the terminal status. Anything
 * significantly larger usually means we dropped a poll, retried through
 * transient errors, or the process paused (GC, event loop starvation).
 */
const SHOPIFY_TIMESTAMP_DRIFT_WARN_MS = 30_000;

/**
 * Called when a sub-op reaches a terminal status and Shopify has
 * reported authoritative `createdAt`/`completedAt` timestamps. Replaces
 * our locally-stamped `startedAt`/`finishedAt` with Shopify's values so
 * the recorded duration matches what actually happened server-side,
 * not what we observed through poll latency + retries.
 *
 * Logs a warning if the local vs Shopify timestamps diverge by more
 * than `SHOPIFY_TIMESTAMP_DRIFT_WARN_MS` — useful for spotting stuck
 * polls or process-level pauses in production.
 */
function reconcileOpTimingWithShopify(op: BulkSubOperation, label: string) {
  if (op.shopifyCreatedAt) {
    const shopifyStart = new Date(op.shopifyCreatedAt).getTime();
    if (Number.isFinite(shopifyStart) && shopifyStart > 0) {
      const drift = Math.abs(shopifyStart - op.startedAt);
      if (drift > SHOPIFY_TIMESTAMP_DRIFT_WARN_MS) {
        console.warn(
          `${label} startedAt drift ${Math.round(drift / 1000)}s — ` +
            `local=${new Date(op.startedAt).toISOString()} ` +
            `shopify=${op.shopifyCreatedAt}`,
        );
      }
      op.startedAt = shopifyStart;
    }
  }
  if (op.shopifyCompletedAt) {
    const shopifyEnd = new Date(op.shopifyCompletedAt).getTime();
    if (Number.isFinite(shopifyEnd) && shopifyEnd > 0) {
      if (op.finishedAt) {
        const drift = Math.abs(shopifyEnd - op.finishedAt);
        if (drift > SHOPIFY_TIMESTAMP_DRIFT_WARN_MS) {
          console.warn(
            `${label} finishedAt drift ${Math.round(drift / 1000)}s — ` +
              `local=${new Date(op.finishedAt).toISOString()} ` +
              `shopify=${op.shopifyCompletedAt}`,
          );
        }
      }
      op.finishedAt = shopifyEnd;
    }
  }
}

// ---------------------------------------------------------------------------
// Helper: push a timeline point
// ---------------------------------------------------------------------------

function pushTimeline(state: BenchmarkState) {
  const point = {
    timestamp: Date.now() - state.startedAt,
    syncCompleted: state.sync.completed,
    bulkCompleted: state.bulk.completed,
    bulkOps: state.bulk.operations.map((op) => op.completed),
  };
  const last = state.timeline[state.timeline.length - 1];
  if (
    last !== undefined &&
    Math.floor(point.timestamp / 1000) === Math.floor(last.timestamp / 1000)
  ) {
    state.timeline[state.timeline.length - 1] = point;
  } else {
    state.timeline.push(point);
  }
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

  /**
   * Block until the bucket has enough points for one request.
   *
   * Concurrent callers are safe without serialization: `restore() → check →
   * decrement` has no `await` between the check and the decrement, so it's
   * atomic within JS's single-threaded event loop. Removing the serialized
   * promise chain lets multiple waiters cycle through refills in parallel
   * instead of queueing behind each other's 10ms sleeps — meaningful when
   * we have 60+ requests in flight against a depleted bucket.
   */
  async waitForBudget(cost: number): Promise<void> {
    while (true) {
      this.restore();
      if (this.available >= cost) {
        this.available -= cost;
        return;
      }
      // Sleep just long enough for the bucket to refill the deficit. 10ms
      // minimum gives ~100 cycles/sec per waiter — low enough overhead that
      // we can check frequently without melting the event loop.
      const deficit = cost - this.available;
      const waitMs = Math.max(10, (deficit / this.restoreRate) * 1000);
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

  /**
   * Sync limit parameters from the actual API response.
   *
   * Deliberately *does not* overwrite `available` from `currentlyAvailable`.
   * That value was captured at the server when the query completed, which
   * happened ~latency/2 before we received the response. By the time we
   * process it, the real server bucket has already refilled further. Blindly
   * overwriting our local view with the stale snapshot undercounts budget
   * and caps us below the theoretical steady rate. We trust our local
   * decrement-and-restore math for `available` and only use the server
   * response to track shop-specific `restoreRate` and `maximumAvailable`.
   *
   * The one place we *do* slam `available` is `recordThrottle()`, because a
   * 429 is unambiguous: the bucket is empty regardless of our local view.
   */
  updateFromResponse(throttleStatus: {
    currentlyAvailable?: number;
    restoreRate?: number;
    maximumAvailable?: number;
  }) {
    if (throttleStatus.restoreRate !== undefined) {
      this.restoreRate = throttleStatus.restoreRate;
    }
    if (throttleStatus.maximumAvailable !== undefined) {
      this.max = throttleStatus.maximumAvailable;
    }
    // Only use `currentlyAvailable` as a floor — if the server says the
    // bucket is very low, trust that over our (possibly optimistic) local
    // view. Never raise local above what we've computed; the server value
    // is always stale upward.
    if (
      throttleStatus.currentlyAvailable !== undefined &&
      throttleStatus.currentlyAvailable < this.available
    ) {
      this.available = throttleStatus.currentlyAvailable;
      this.lastRestore = Date.now();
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
   *   concurrency = steadyRate * avgLatency / 1000
   *
   * Cap is `5x steadyRate` — generous enough to absorb latency spikes and
   * cost variance (rich products have `actualQueryCost` that fluctuates),
   * still low enough that we're not bombarding the API if latency runs away.
   * The token bucket is the actual enforcer; this cap just bounds how many
   * simultaneous in-flight requests we'll queue on the bucket.
   */
  getTargetConcurrency(): number {
    if (this.avgLatencyMs === 0) return 10; // no data yet — start with a reasonable burst

    const steadyRate = this.restoreRate / this.avgCost; // req/sec
    const needed = steadyRate * (this.avgLatencyMs / 1000);
    const maxConcurrency = Math.ceil(steadyRate * 5);
    return Math.max(1, Math.min(maxConcurrency, Math.round(needed)));
  }

  getTotalThrottles() { return this.totalThrottles; }
  getAvailable(): number { this.restore(); return this.available; }
  getAvgLatency(): number { return this.avgLatencyMs; }
  getAvgCost(): number { return this.avgCost; }
  getRestoreRate(): number { return this.restoreRate; }
  getMax(): number { return this.max; }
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
  planOrProducts: BenchmarkPlan | ProductCreateInput[],
) {
  const state = getBenchmark(benchmarkId);
  if (!state) return;

  const controller = new RateController();
  // Start with enough in-flight requests to saturate the initial 1000-point
  // burst bucket immediately instead of ramping up from 3. The controller
  // adapts downward as soon as the first few responses land if this is too
  // aggressive for the actual cost/latency.
  let concurrency = 80;

  // Callers used to pass a fully-materialized product array. For very large
  // runs (500k+) holding that much in memory alongside the JSONL buffers
  // starves the rest of the process, so we now prefer a plan — the sync
  // worker generates each input lazily right before the HTTP call.
  const isArrayForm = Array.isArray(planOrProducts);
  const total = isArrayForm ? planOrProducts.length : planOrProducts.productCount;
  // Namespace this run's sync-path handles per (productTag, "s") so they
  // can't collide with the bulk path's products (which use a "b" suffix).
  // See product-generator's generateProduct() comment for context.
  const syncHandlePrefix = state.productTag ? `${state.productTag}-s` : undefined;
  const productAt = isArrayForm
    ? (i: number) => planOrProducts[i]!
    : (i: number) => generateProductAt(planOrProducts, i, syncHandlePrefix);

  state.sync.concurrency = concurrency;
  console.log(`[sync] Starting with ${total} products, initial concurrency=${concurrency}`);

  const operations: Array<() => Promise<void>> = Array.from({ length: total }, (_, i) => {
    return async () => {
      // Bail immediately if the user canceled while we were queued.
      if (isBenchmarkCancelled(benchmarkId)) return;
      const product = productAt(i);
      let attempt = 0;

      while (true) {
        const currentState = getBenchmark(benchmarkId);
        if (!currentState) return;
        if (currentState.cancelled) return;

        await controller.waitForBudget(controller.getAvgCost());
        // Re-check after the budget wait — cancellation could have landed
        // while we were sleeping on token refill.
        if (isBenchmarkCancelled(benchmarkId)) return;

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

          // Point consumption is the primary rate-limit signal (shared
          // between mutations and paginated queries since each call has a
          // different cost).
          if (typeof actualCost === "number" && actualCost > 0) {
            currentState.sync.pointsConsumed += actualCost;
          }
          currentState.sync.avgCost = controller.getAvgCost();
          currentState.sync.restoreRate = controller.getRestoreRate();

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
              if (isBenchmarkCancelled(benchmarkId)) return;
              continue;
            }
            // Non-throttle user error — retry up to 3 times (could be transient)
            attempt++;
            if (attempt <= 3) {
              console.log(`[sync] User error (attempt ${attempt}/3): ${userErrors[0]?.message}`);
              await sleep(1000 * attempt);
              if (isBenchmarkCancelled(benchmarkId)) return;
              continue;
            }
            console.log(`[sync] Giving up after ${attempt} attempts: ${userErrors[0]?.message}`);
            currentState.sync.errors++;
            currentState.sync.completed++;
            pushTimeline(currentState);
            return;
          }

          // Capture the created product's GID for later cleanup. The mutation
          // already asks for `product { id }` so this is free.
          const createdId = json?.data?.productCreate?.product?.id as string | undefined;
          if (createdId) currentState.sync.createdProductIds.push(createdId);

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
            if (isBenchmarkCancelled(benchmarkId)) return;
            continue;
          }

          // Non-throttle exception — retry up to 3 times
          attempt++;
          if (attempt <= 3) {
            console.log(`[sync] Exception (attempt ${attempt}/3): ${error.message}`);
            await sleep(1000 * attempt);
            if (isBenchmarkCancelled(benchmarkId)) return;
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
    // Cancellation short-circuit: stop dispatching new workers. Already
    // in-flight workers will wind down on their own checks above.
    if (isBenchmarkCancelled(benchmarkId)) {
      console.log(`[sync] Cancelled — ${executing.size} workers still winding down`);
      // Wait for any in-flight workers to exit (they'll see cancelled too
      // and return quickly), then break.
      if (executing.size > 0) await Promise.all(executing);
      break;
    }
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
      `[sync] Done: ${finalState.sync.completed}/${total} created, ` +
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
 * Download and parse a completed bulk mutation result JSONL file. Returns
 * both the newly-created product GIDs and the userErrors from rows that
 * Shopify silently rejected (e.g. `Handle has already been taken`) — the
 * bulk op status stays `COMPLETED` even when individual lines fail, so
 * `rootObjectCount` overcounts vs. what was actually created.
 *
 * Each line looks roughly like:
 *   {"data":{"productCreate":{"product":{"id":"..."},"userErrors":[]}}, "__lineNumber":0}
 * or for a failed row:
 *   {"data":{"productCreate":{"product":null,"userErrors":[{"field":["handle"],"message":"…"}]}}, "__lineNumber":44}
 */
export async function parseBulkMutationResult(url: string): Promise<{
  ids: string[];
  userErrorCount: number;
  userErrorMessages: string[];
}> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) {
      console.warn(`[bulk-result] Failed to fetch (${resp.status}): ${url}`);
      return { ids: [], userErrorCount: 0, userErrorMessages: [] };
    }
    const body = await resp.text();
    const ids: string[] = [];
    let userErrorCount = 0;
    const seenMessages = new Set<string>();
    for (const line of body.split("\n")) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        const mutation = parsed?.data?.productCreate;
        if (!mutation) continue;
        const id = mutation.product?.id as string | undefined;
        if (typeof id === "string" && id.startsWith("gid://shopify/Product/")) {
          ids.push(id);
        }
        const errs = mutation.userErrors;
        if (Array.isArray(errs) && errs.length > 0) {
          userErrorCount++;
          for (const e of errs) {
            const msg = typeof e?.message === "string" ? e.message : null;
            if (msg) seenMessages.add(msg);
          }
        }
      } catch {
        // Skip malformed lines.
      }
    }
    return {
      ids,
      userErrorCount,
      userErrorMessages: [...seenMessages].slice(0, 5),
    };
  } catch (err) {
    console.warn("[bulk-result] parseBulkMutationResult threw:", err);
    return { ids: [], userErrorCount: 0, userErrorMessages: [] };
  }
}

/**
 * Back-compat wrapper for the cleanup path, which only needs the GIDs.
 * Defers to the richer `parseBulkMutationResult`.
 */
export async function extractProductIdsFromBulkResultUrl(url: string): Promise<string[]> {
  const { ids } = await parseBulkMutationResult(url);
  return ids;
}

/**
 * Stage + upload a single chunk's JSONL to Shopify. Returns the signed
 * `stagedUploadPath` needed to start a bulk operation, plus the byte count.
 *
 * Staging and uploading are split from "start the bulk op" so we can run
 * them during the preparation phase — the UI shows "Uploading file 3 of 18…"
 * while we work through the queue, and the benchmark clock only starts once
 * the first batch of uploads is ready.
 */
async function stageAndUploadChunk(
  admin: AdminGraphQL,
  chunkIndex: number,
  jsonlChunk: string,
): Promise<{ stagedPath: string; bytes: number } | null> {
  const label = `[bulk #${chunkIndex}]`;
  const bytes = Buffer.byteLength(jsonlChunk, "utf8");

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
  console.log(`${label} Uploading JSONL (${(bytes / 1024 / 1024).toFixed(1)} MB)...`);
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

  return { stagedPath: keyParam.value as string, bytes };
}

/**
 * Kick off a `bulkOperationRunMutation` using a previously-staged upload.
 * Returns the bulk operation id if successful, null on failure.
 */
async function startBulkOpFromStagedPath(
  admin: AdminGraphQL,
  chunkIndex: number,
  stagedPath: string,
): Promise<string | null> {
  const label = `[bulk #${chunkIndex}]`;
  const bulkResponse = await admin.graphql(BULK_OPERATION_RUN_MUTATION, {
    variables: {
      mutation: PRODUCT_CREATE_BULK_MUTATION,
      stagedUploadPath: stagedPath,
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
  return bulkOp.id as string;
}

/**
 * Cancel any non-terminal bulk operations on the shop so we can queue our own.
 * Shared prerequisite for both the benchmark and cleanup flows.
 */
async function cancelExistingBulkOps(admin: AdminGraphQL, label: string): Promise<void> {
  console.log(`${label} Checking for existing bulk operations...`);
  try {
    const listResp = await admin.graphql(BULK_OPERATIONS_LIST);
    const listJson: any = await listResp.json();
    const existingOps = listJson?.data?.bulkOperations?.nodes ?? [];
    const activeOps = existingOps.filter((op: any) => !TERMINAL_STATUSES.has(op.status));
    if (activeOps.length === 0) return;

    console.log(`${label} Found ${activeOps.length} active operation(s), canceling...`);
    for (const op of activeOps) {
      console.log(`${label} Canceling ${op.id} (${op.status})`);
      await admin.graphql(BULK_OPERATION_CANCEL, { variables: { id: op.id } });
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(1000);
      const checkResp = await admin.graphql(BULK_OPERATIONS_LIST);
      const checkJson: any = await checkResp.json();
      const checkOps = checkJson?.data?.bulkOperations?.nodes ?? [];
      const stillActive = checkOps.filter((op: any) => !TERMINAL_STATUSES.has(op.status));
      if (stillActive.length === 0) break;
    }
  } catch (err) {
    console.warn(`${label} Failed to check/cancel existing:`, err);
  }
}

/**
 * Size-and-queue-aware bulk submission.
 *
 * Generates + uploads the first wave of {@link MAX_BULK_OPS} chunks *before*
 * the benchmark clock starts (so the UI can show concrete generate/upload
 * progress), then starts those ops. The remaining chunks stay in a queue
 * and are generated + uploaded + started as earlier ops complete — handled
 * by {@link pollBulkBenchmarks}.
 *
 * Returns true if at least one wave-1 op started successfully.
 */
export async function prepareBulkBenchmark(
  admin: AdminGraphQL,
  benchmarkId: string,
): Promise<boolean> {
  const state = getBenchmark(benchmarkId);
  if (!state) return false;
  const plan = state.plan;
  if (!plan || plan.chunks.length === 0) return false;

  // Bulk-path handles use the per-run productTag + "-b" suffix so they
  // never collide with sync's `-s` handles. Without this, concurrent
  // productCreate calls on the same auto-derived handle would race and
  // one path would lose ~1% of products to `Handle has already been
  // taken` userErrors.
  const bulkHandlePrefix = state.productTag ? `${state.productTag}-b` : undefined;

  try {
    state.bulk.status = "CANCELING_PREVIOUS";
    await cancelExistingBulkOps(admin, "[bulk]");

    // Initialize sub-operations up front so the UI can see them immediately.
    const now = Date.now();
    state.bulk.operations = plan.chunks.map((chunk, i) => ({
      index: i,
      status: "QUEUED",
      completed: 0,
      total: chunk.productEnd - chunk.productStart,
      startedAt: now,
    }));
    state.bulk.queuedChunks = plan.chunks.length;

    // Wave 1: first MAX_BULK_OPS chunks become the starting batch. The rest
    // wait in the queue and are claimed by `pollBulkBenchmarks` as running
    // ops complete.
    const firstWaveCount = Math.min(MAX_BULK_OPS, plan.chunks.length);
    state.bulk.status = "PREPARING";
    state.bulk.preparation.stage = "generating";
    state.bulk.preparation.startedAt = Date.now();
    pushTimeline(state);

    const preparedChunks: Array<{ chunkIndex: number; stagedPath: string; bytes: number }> = [];
    for (let i = 0; i < firstWaveCount; i++) {
      if (isBenchmarkCancelled(benchmarkId)) {
        console.log("[bulk] Cancelled during preparation");
        return false;
      }
      const subOp = state.bulk.operations[i]!;
      state.bulk.preparation.stage = "generating";
      state.bulk.preparation.message =
        `Generating chunk ${i + 1} of ${plan.chunks.length}`;
      subOp.status = "GENERATING";

      const { jsonl, bytes } = materializeChunk(plan, i, bulkHandlePrefix);
      state.bulk.preparation.generatedChunks = i + 1;

      state.bulk.preparation.stage = "uploading";
      state.bulk.preparation.message =
        `Uploading chunk ${i + 1} of ${plan.chunks.length} ` +
        `(${(bytes / 1024 / 1024).toFixed(1)} MB)`;
      subOp.status = "UPLOADING";
      subOp.uploadBytes = bytes;

      const result = await stageAndUploadChunk(admin, i, jsonl);
      if (!result) {
        subOp.status = "FAILED";
        subOp.error = "Failed to upload";
        subOp.finishedAt = Date.now();
        continue;
      }
      preparedChunks.push({ chunkIndex: i, stagedPath: result.stagedPath, bytes: result.bytes });
      subOp.status = "UPLOADED";
      state.bulk.preparation.uploadedChunks += 1;
      state.bulk.preparation.uploadedBytes += result.bytes;
    }

    if (preparedChunks.length === 0) {
      state.bulk.status = "FAILED";
      state.bulk.error = "All wave-1 bulk uploads failed";
      state.bulk.done = true;
      state.bulk.finishedAt = Date.now();
      return false;
    }

    // Wave 1 start: kick off each prepared op. Sequential + quick — just
    // one `bulkOperationRunMutation` per prepared chunk.
    state.bulk.preparation.stage = "ready";
    state.bulk.preparation.message =
      `Starting ${preparedChunks.length} bulk operation(s)`;
    state.bulk.status = "STARTING";
    pushTimeline(state);

    for (const prepared of preparedChunks) {
      const subOp = state.bulk.operations[prepared.chunkIndex]!;
      const opId = await startBulkOpFromStagedPath(admin, prepared.chunkIndex, prepared.stagedPath);
      if (opId) {
        subOp.operationId = opId;
        subOp.status = "CREATED";
        state.bulk.queuedChunks = Math.max(0, state.bulk.queuedChunks - 1);
      } else {
        subOp.status = "FAILED";
        subOp.error = "Failed to start";
        subOp.finishedAt = Date.now();
      }
    }

    const started = state.bulk.operations.filter((op) => op.operationId);
    if (started.length === 0) {
      state.bulk.status = "FAILED";
      state.bulk.error = "All wave-1 bulk ops failed to start";
      state.bulk.done = true;
      state.bulk.finishedAt = Date.now();
      return false;
    }

    // Wait briefly for the started ops to reach RUNNING so the benchmark
    // clock starts from a realistic point. Same logic as the old
    // `submitBulkBenchmarks` STARTING loop, just bounded.
    for (let attempt = 0; attempt < 60; attempt++) {
      await sleep(1000);
      const pending = started.filter(
        (op) => op.status !== "RUNNING" && !TERMINAL_STATUSES.has(op.status),
      );
      if (pending.length === 0) break;
      try {
        const pendingIds = pending.map((op) =>
          op.operationId!.replace("gid://shopify/BulkOperation/", ""),
        );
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
      } catch {
        /* retry */
      }
    }

    state.bulk.preparation.finishedAt = Date.now();
    state.bulk.status = "RUNNING";
    return true;
  } catch (error) {
    console.error("[bulk] prepareBulkBenchmark threw:", error);
    state.bulk.status = "FAILED";
    state.bulk.error = error instanceof Error ? error.message : String(error);
    state.bulk.done = true;
    state.bulk.finishedAt = Date.now();
    return false;
  }
}

/** @deprecated kept for back-compat with the old API shape. Prefer prepareBulkBenchmark. */
export async function submitBulkBenchmarks(
  admin: AdminGraphQL,
  benchmarkId: string,
  _jsonlChunks: string[],
  _chunkSizes: number[],
): Promise<boolean> {
  return prepareBulkBenchmark(admin, benchmarkId);
}

/**
 * Generate + upload + start the next queued chunk in the plan. Called by the
 * poll loop whenever a running op reaches a terminal state, so queued
 * chunks keep the in-flight count at {@link MAX_BULK_OPS}.
 */
async function startNextQueuedChunk(
  admin: AdminGraphQL,
  benchmarkId: string,
): Promise<boolean> {
  const state = getBenchmark(benchmarkId);
  if (!state) return false;
  if (state.cancelled) return false;
  const plan = state.plan;
  if (!plan) return false;
  // Find the next chunk index that has no operation yet and isn't FAILED.
  const next = state.bulk.operations.find(
    (op) => op.status === "QUEUED" && !op.operationId,
  );
  if (!next) return false;

  // Same per-path handle prefix as the wave-1 chunks — see
  // prepareBulkBenchmark for context. Resolved each call so the value
  // tracks the in-memory state's productTag without caching staleness.
  const bulkHandlePrefix = state.productTag ? `${state.productTag}-b` : undefined;

  const label = `[bulk #${next.index}]`;
  try {
    next.status = "GENERATING";
    const { jsonl, bytes } = materializeChunk(plan, next.index, bulkHandlePrefix);
    state.bulk.preparation.generatedChunks += 1;

    next.status = "UPLOADING";
    next.uploadBytes = bytes;
    const result = await stageAndUploadChunk(admin, next.index, jsonl);
    if (!result) {
      next.status = "FAILED";
      next.error = "Failed to upload";
      next.finishedAt = Date.now();
      return false;
    }
    state.bulk.preparation.uploadedChunks += 1;
    state.bulk.preparation.uploadedBytes += result.bytes;

    next.status = "UPLOADED";
    const opId = await startBulkOpFromStagedPath(admin, next.index, result.stagedPath);
    if (!opId) {
      next.status = "FAILED";
      next.error = "Failed to start";
      next.finishedAt = Date.now();
      return false;
    }
    next.operationId = opId;
    next.status = "CREATED";
    next.startedAt = Date.now();
    state.bulk.queuedChunks = Math.max(0, state.bulk.queuedChunks - 1);
    console.log(`${label} Queued chunk now started as ${opId}`);
    return true;
  } catch (err) {
    next.status = "FAILED";
    next.error = err instanceof Error ? err.message : String(err);
    next.finishedAt = Date.now();
    console.error(`${label} startNextQueuedChunk threw:`, err);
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
    if (currentState.cancelled) {
      console.log("[bulk poll] Cancelled — exiting");
      return;
    }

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
    const queuedOps = currentState.bulk.operations.filter(
      (op) => op.status === "QUEUED" && !op.operationId,
    );

    if (activeOps.length === 0 && queuedOps.length === 0) {
      // All done — nothing running and nothing waiting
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

    // If everything that was running has finished but there are still chunks
    // waiting, spin up a refill wave synchronously before the next poll so
    // the active pool doesn't sit empty.
    if (activeOps.length === 0 && queuedOps.length > 0) {
      const slots = Math.min(MAX_BULK_OPS, queuedOps.length);
      for (let i = 0; i < slots; i++) {
        await startNextQueuedChunk(admin, benchmarkId);
      }
      continue;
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
            if (typeof op.url === "string" && op.url) subOp.resultUrl = op.url;
          } else {
            subOp.error = `${op.status}${op.errorCode ? ` (${op.errorCode})` : ""}`;
          }
          // Anchor op.startedAt / op.finishedAt on Shopify's authoritative
          // timestamps now that the op is terminal. Our locally stamped
          // values include poll latency and retry overhead; Shopify's
          // are the source of truth for actual server-side runtime.
          reconcileOpTimingWithShopify(subOp, `[bulk #${subOp.index}]`);
          console.log(`[bulk #${subOp.index}] Finished: ${op.status} rootObjects=${rootCount}`);
        }
      }

      // Whenever a slot opens up (any op reached terminal state), start
      // generating + uploading the next queued chunk so we keep the
      // concurrency at MAX_BULK_OPS. We fire these sequentially — the
      // staged upload is the slow part and running two at once doesn't
      // buy us anything.
      const stillActive = currentState.bulk.operations.filter(
        (op) => op.operationId && !TERMINAL_STATUSES.has(op.status),
      ).length;
      const stillQueued = currentState.bulk.operations.some(
        (op) => op.status === "QUEUED" && !op.operationId,
      );
      const freeSlots = Math.max(0, MAX_BULK_OPS - stillActive);
      if (freeSlots > 0 && stillQueued) {
        for (let i = 0; i < freeSlots; i++) {
          const started = await startNextQueuedChunk(admin, benchmarkId);
          if (!started) break;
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
// Query Benchmark Runners — export every product
// ---------------------------------------------------------------------------

/**
 * Build the `query` argument string for `products(query: …)` from a
 * `created_at:` window. Returns `null` for no filter so the variable
 * stays nullable on the GraphQL side.
 */
function buildCreatedAtQuery(
  range?: { start: string; end: string },
): string | null {
  if (!range) return null;
  return `created_at:>='${range.start}' created_at:<='${range.end}'`;
}

/**
 * Best-effort preflight: ask Shopify how many products exist so the UI can
 * render a real progress bar. Falls back to 0 (indeterminate) on failure.
 *
 * Used by the query-test scope picker — the optional `createdAtRange`
 * mirrors what the runners filter by. For the cleanup/danger-zone count
 * (products tagged with the shared cleanup tag), see {@link fetchProductsCountByTag}.
 */
export async function fetchProductsCount(
  admin: AdminGraphQL,
  createdAtRange?: { start: string; end: string },
): Promise<number> {
  return runProductsCountQuery(admin, buildCreatedAtQuery(createdAtRange));
}

/**
 * Tag-scoped variant of {@link fetchProductsCount}. Used by the History page's
 * danger-zone count to size up "products tagged with our shared cleanup tag"
 * — a cleanup-domain concern, not a query-test scope.
 */
export async function fetchProductsCountByTag(
  admin: AdminGraphQL,
  tag: string,
): Promise<number> {
  return runProductsCountQuery(admin, `tag:'${tag}'`);
}

async function runProductsCountQuery(
  admin: AdminGraphQL,
  query: string | null,
): Promise<number> {
  try {
    const resp = await admin.graphql(PRODUCTS_COUNT_QUERY, {
      variables: { query },
    });
    const json: any = await resp.json();
    const count = json?.data?.productsCount?.count;
    return typeof count === "number" ? count : 0;
  } catch (err) {
    console.warn("[query] Failed to fetch productsCount:", err);
    return 0;
  }
}

/**
 * Walks `products(first: N, after: cursor)` with the full field selection and
 * drains every page. Uses the same {@link RateController} as the mutation
 * runner so we benchmark against the actual point budget, not a fixed
 * requests/second cap — a paginated query with rich fields costs 50-150
 * points per page depending on the data, so req/sec is meaningless.
 */
export async function runSyncQueryBenchmark(
  admin: AdminGraphQL,
  benchmarkId: string,
  pageSize: number,
  options: {
    createdAtRange?: { start: string; end: string };
    includeVariants: boolean;
  } = { includeVariants: true },
) {
  const state = getBenchmark(benchmarkId);
  if (!state) return;

  const controller = new RateController();
  let cursor: string | null = null;
  let hasNext = true;
  let aborted: string | null = null;
  const startedAt = Date.now();

  console.log(`[sync-query] Starting pagination with pageSize=${pageSize}`);

  while (hasNext) {
    const currentState = getBenchmark(benchmarkId);
    if (!currentState) return;
    if (currentState.cancelled) {
      console.log("[sync-query] Cancelled — exiting pagination");
      return;
    }

    // Estimate cost for budgeting before the request. Each page costs
    // roughly `avgCost` points; if we have no data yet, guess high to be
    // safe against large bursts.
    const estCost = controller.getAvgCost() || 50;
    await controller.waitForBudget(estCost);
    if (isBenchmarkCancelled(benchmarkId)) {
      console.log("[sync-query] Cancelled during budget wait");
      return;
    }

    let attempt = 0;
    while (attempt < 4) {
      const requestStart = Date.now();
      try {
        const response = await admin.graphql(PRODUCTS_PAGINATED_QUERY, {
          variables: {
            first: pageSize,
            after: cursor,
            query: buildCreatedAtQuery(options.createdAtRange),
            includeVariants: options.includeVariants,
          },
        });
        const latencyMs = Date.now() - requestStart;
        const json: any = await response.json();

        if (json?.errors?.length) {
          const throttled = json.errors.some((e: any) =>
            String(e?.message ?? "").toLowerCase().includes("throttl"),
          );
          if (throttled) {
            controller.recordThrottle();
            currentState.sync.throttles++;
            attempt++;
            const backoff = Math.min(2000 * Math.pow(1.5, attempt - 1), 15000);
            await sleep(backoff);
            if (isBenchmarkCancelled(benchmarkId)) return;
            continue;
          }
          currentState.sync.errors++;
          throw new Error(json.errors[0].message);
        }

        const throttleStatus = json?.extensions?.cost?.throttleStatus;
        if (throttleStatus) controller.updateFromResponse(throttleStatus);
        const actualCost: number | undefined = json?.extensions?.cost?.actualQueryCost;
        controller.recordSuccess(latencyMs, actualCost);
        if (typeof actualCost === "number" && actualCost > 0) {
          currentState.sync.pointsConsumed += actualCost;
        }
        currentState.sync.avgCost = controller.getAvgCost();
        currentState.sync.restoreRate = controller.getRestoreRate();

        const edges = json?.data?.products?.edges ?? [];
        const pageInfo = json?.data?.products?.pageInfo;
        currentState.sync.completed += edges.length;
        // Keep total at least as large as what we've seen — if the preflight
        // count missed recent products we still render a sensible bar.
        if (currentState.sync.completed > currentState.sync.total) {
          currentState.sync.total = currentState.sync.completed;
        }
        cursor = pageInfo?.endCursor ?? null;
        hasNext = !!pageInfo?.hasNextPage;
        pushTimeline(currentState);
        break;
      } catch (err) {
        attempt++;
        if (attempt >= 4) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[sync-query] Giving up after ${attempt} attempts:`, msg);
          currentState.sync.errors++;
          // Remember why we stopped so we can attach it to the run. Without
          // this the UI would silently show partial data and still try to
          // declare a winner comparing an incomplete sync vs a complete bulk.
          aborted = `Sync pagination aborted after ${attempt} failed attempts on a page: ${msg}`;
          hasNext = false;
          break;
        }
        await sleep(1000 * attempt);
        if (isBenchmarkCancelled(benchmarkId)) return;
      }
    }
  }

  const finalState = getBenchmark(benchmarkId);
  if (finalState) {
    finalState.sync.done = true;
    finalState.sync.finishedAt = Date.now();
    finalState.sync.avgConcurrency = 1; // paginated — one in-flight at a time
    if (aborted) {
      // Surface the abort reason on the bulk side's `error` field — that's
      // what the results view displays in the "completed with errors"
      // banner. Only set it if bulk didn't already set its own error.
      if (!finalState.bulk.error) finalState.bulk.error = aborted;
    }
    const duration = (finalState.sync.finishedAt - startedAt) / 1000;
    const ptsPerSec = finalState.sync.pointsConsumed / Math.max(duration, 0.001);
    console.log(
      `[sync-query] Done: ${finalState.sync.completed} products, ` +
      `${finalState.sync.pointsConsumed.toFixed(0)} pts ` +
      `(${ptsPerSec.toFixed(0)} pts/sec), ` +
      `${duration.toFixed(1)}s` +
      (aborted ? ` [ABORTED]` : ""),
    );
    pushTimeline(finalState);
  }
}

/**
 * Fire a single `bulkOperationRunQuery` and poll it to completion.
 *
 * Shopify allows only one bulk *query* operation in flight per shop+app at
 * a time (separate from the mutation concurrency cap). So this is always a
 * single op, not a fan-out like the mutation path.
 */
/**
 * Submit the bulk query and wait for Shopify to accept it. Mirrors
 * `prepareBulkBenchmark` for mutations: returns `true` once we have an
 * `operationId` back (the caller can then reset clocks and start the
 * sync runner). Returns `false` on submission failure.
 *
 * Splitting this out of `runBulkQueryBenchmark` keeps the query path
 * consistent with the mutation path — neither side lets sync start
 * racing against a bulk op that hasn't been accepted yet. Without this,
 * large stores would show "Sync API Running · 3000 products" while
 * "Bulk API PREPARING" for the first ~30s, which is misleading.
 */
export async function prepareBulkQueryBenchmark(
  admin: AdminGraphQL,
  benchmarkId: string,
  options: {
    createdAtRange?: { start: string; end: string };
    includeVariants: boolean;
  } = { includeVariants: true },
): Promise<boolean> {
  const state = getBenchmark(benchmarkId);
  if (!state) return false;

  try {
    // Cancel any stale bulk ops first so we're not stuck behind a previous run.
    state.bulk.status = "PREPARING";
    await cancelExistingBulkOps(admin, "[bulk-query]");
    if (isBenchmarkCancelled(benchmarkId)) return false;

    // Submit the bulk query.
    state.bulk.status = "STARTING";
    const startResp = await admin.graphql(BULK_OPERATION_RUN_QUERY, {
      variables: {
        query: buildProductsBulkQuery({
          createdAtRange: options.createdAtRange,
          includeVariants: options.includeVariants,
        }),
      },
    });
    const startJson: any = await startResp.json();
    const op = startJson?.data?.bulkOperationRunQuery?.bulkOperation;
    const errors = startJson?.data?.bulkOperationRunQuery?.userErrors;
    if (errors?.length || !op?.id) {
      const msg =
        errors?.map((e: any) => e.message).join(", ") ||
        "Failed to start bulk query";
      state.bulk.status = "FAILED";
      state.bulk.error = msg;
      state.bulk.done = true;
      state.bulk.finishedAt = Date.now();
      return false;
    }

    // Accepted. The sub-op's startedAt will be overwritten by the caller
    // once it resets clocks for a fair race.
    state.bulk.operations = [{
      index: 0,
      operationId: op.id,
      status: op.status ?? "CREATED",
      completed: 0,
      total: state.bulk.total,
      startedAt: Date.now(),
    }];
    state.bulk.status = "RUNNING";
    return true;
  } catch (err) {
    console.error("[bulk-query] Failed to submit:", err);
    state.bulk.status = "FAILED";
    state.bulk.error = err instanceof Error ? err.message : String(err);
    state.bulk.done = true;
    state.bulk.finishedAt = Date.now();
    return false;
  }
}

/**
 * Poll a previously-submitted bulk query (via `prepareBulkQueryBenchmark`)
 * until it reaches a terminal status. Caller is responsible for having
 * populated `state.bulk.operations[0].operationId` — we read it directly.
 */
export async function runBulkQueryBenchmark(
  admin: AdminGraphQL,
  benchmarkId: string,
): Promise<void> {
  const state = getBenchmark(benchmarkId);
  if (!state) return;

  const opEntry = state.bulk.operations[0];
  if (!opEntry?.operationId) {
    // Nothing to poll — prepare must have failed. `prepareBulkQueryBenchmark`
    // already set the terminal state; just bail.
    return;
  }
  const operationId = opEntry.operationId;

  try {
    // Poll until terminal. Here `rootObjectCount` counts products; `objectCount`
    // counts every node (products + variants + metafields + etc.), so we use
    // rootObjectCount for the "products processed" progress.
    const idOnly = operationId.replace("gid://shopify/BulkOperation/", "");
    while (true) {
      await sleep(3000);
      const currentState = getBenchmark(benchmarkId);
      if (!currentState) return;
      if (currentState.cancelled) {
        console.log("[bulk-query] Cancelled — exiting poll");
        return;
      }
      try {
        const pollResp = await admin.graphql(BULK_OPERATIONS_POLL, {
          variables: { ids: `id:${idOnly}` },
        });
        const pollJson: any = await pollResp.json();
        const node = pollJson?.data?.bulkOperations?.nodes?.[0];
        if (!node) continue;
        const subOp = currentState.bulk.operations[0]!;
        subOp.status = node.status;
        const rootCount = parseInt(node.rootObjectCount || "0", 10);
        subOp.completed = Number.isFinite(rootCount) ? rootCount : subOp.completed;
        currentState.bulk.completed = subOp.completed;
        if (node.createdAt) subOp.shopifyCreatedAt = node.createdAt;
        if (node.completedAt) subOp.shopifyCompletedAt = node.completedAt;
        pushTimeline(currentState);
        if (TERMINAL_STATUSES.has(node.status)) {
          subOp.finishedAt = Date.now();
          if (node.status === "COMPLETED") {
            subOp.completed = Math.max(subOp.completed, rootCount);
            if (node.url) subOp.resultUrl = node.url;
            currentState.bulk.completed = subOp.completed;
            if (currentState.bulk.completed > currentState.bulk.total) {
              currentState.bulk.total = currentState.bulk.completed;
            }
            currentState.bulk.status = "COMPLETED";
          } else {
            currentState.bulk.status = node.status;
            currentState.bulk.error =
              `${node.status}${node.errorCode ? ` (${node.errorCode})` : ""}`;
            subOp.error = currentState.bulk.error;
          }
          // Anchor op.startedAt / op.finishedAt on Shopify's authoritative
          // timestamps now that the op is terminal. Keep the aggregate
          // bulk.finishedAt as our local wall-clock time — that marks the
          // moment this process saw the run end, which is what the UI's
          // "Total elapsed" label wants to reflect.
          reconcileOpTimingWithShopify(subOp, "[bulk-query]");
          currentState.bulk.done = true;
          currentState.bulk.finishedAt = Date.now();
          pushTimeline(currentState);
          return;
        }
      } catch (err) {
        console.warn("[bulk-query] Poll error:", err);
      }
    }
  } catch (err) {
    console.error("[bulk-query] Fatal:", err);
    state.bulk.status = "FAILED";
    state.bulk.error = err instanceof Error ? err.message : String(err);
    state.bulk.done = true;
    state.bulk.finishedAt = Date.now();
  }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
