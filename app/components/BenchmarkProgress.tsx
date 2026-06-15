import { ProgressBar } from "./ProgressBar";
import { TimelineChart } from "./TimelineChart";
import { BULK_OP_COLORS, formatElapsed } from "../lib/colors";

interface BulkSubOp {
  index: number;
  operationId?: string;
  status: string;
  completed: number;
  total: number;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Shopify-side createdAt timestamp (ISO) — set once the op starts. */
  shopifyCreatedAt?: string;
  /** Shopify-side completedAt timestamp (ISO) — set once terminal. */
  shopifyCompletedAt?: string;
}

interface BenchmarkData {
  config: { productCount: number; variantsPerProduct: number; queryPageSize?: number };
  type?: "mutations" | "queries";
  /**
   * Per-run cleanup tag (e.g. `bulk-ops-test-abc12345`) stamped on every
   * product the benchmark creates. Surfaced in the UI so users can see
   * the safety net and look up products in the admin via this tag.
   * Only set for mutation benchmarks (queries don't write).
   */
  productTag?: string;
  /**
   * Query-only: ISO 8601 `created_at:` window the runner is filtering
   * products by, or undefined for "all products". Echoed back in the
   * running description.
   */
  queryFilterRange?: { start: string; end: string };
  /** Query-only: whether the variants block is part of the field selection. */
  queryIncludeVariants?: boolean;
  startedAt: number;
  sync: {
    completed: number;
    total: number;
    errors: number;
    done: boolean;
    startedAt: number;
    finishedAt?: number;
    concurrency: number;
    throttles: number;
    pointsConsumed?: number;
    avgCost?: number;
    restoreRate?: number;
  };
  bulk: {
    completed: number;
    total: number;
    status: string;
    done: boolean;
    startedAt: number;
    finishedAt?: number;
    error?: string;
    operations: BulkSubOp[];
  };
  timeline: Array<{
    timestamp: number;
    syncCompleted: number;
    bulkCompleted: number;
    bulkOps?: number[];
  }>;
  done: boolean;
}

interface BenchmarkProgressProps {
  data: BenchmarkData;
  onCancel?: () => void;
  isCanceling?: boolean;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  /**
   * Disable the 300ms width transitions on every progress bar. The
   * transitions are great during live polling (2s updates, smooth ease
   * between them) but during replay the component gets 60fps updates
   * and the transition continually restarts — the bar lags further and
   * further behind reality until updates stop at the end, at which
   * point it catches up in one big slide. Pass `true` from replay mode.
   */
  disableTransitions?: boolean;
}


// Shopify's terminal statuses plus our own client-side markers for in-prep
// work. We bucket an op into one of three UI categories from these.
const TERMINAL_SUCCESS = new Set(["COMPLETED"]);
const TERMINAL_FAILURE = new Set(["FAILED", "CANCELED", "EXPIRED"]);
// States where the op is actively moving: already RUNNING, or still being
// prepared + submitted (our side sets these).
const ACTIVE_STATUSES = new Set([
  "RUNNING",
  "CREATED",
  "STARTING",
  "UPLOADING",
  "UPLOADED",
  "GENERATING",
]);

type OpCategory = "active" | "completed" | "failed" | "queued";

function categorizeOp(status: string): OpCategory {
  if (TERMINAL_SUCCESS.has(status)) return "completed";
  if (TERMINAL_FAILURE.has(status)) return "failed";
  if (status === "QUEUED") return "queued";
  if (ACTIVE_STATUSES.has(status)) return "active";
  // Anything else (e.g. CANCELING) we treat as active so the user still
  // sees it in the top section while it finishes unwinding.
  return "active";
}

function BulkSegmentedProgress({
  data,
  disableTransitions = false,
}: {
  data: BenchmarkData;
  disableTransitions?: boolean;
}) {
  const { bulk } = data;
  const elapsed = ((bulk.finishedAt || Date.now()) - bulk.startedAt) / 1000;
  const rate = elapsed > 0 ? bulk.completed / elapsed : 0;
  const remaining = bulk.total - bulk.completed;
  const etaSeconds = !bulk.done && rate > 0 && remaining > 0 ? remaining / rate : null;

  // Bucket operations by phase so we can render each group compactly.
  // The "active" bucket gets per-op detail; the rest collapse into summaries.
  const active: typeof bulk.operations = [];
  const completed: typeof bulk.operations = [];
  const failed: typeof bulk.operations = [];
  const queued: typeof bulk.operations = [];
  for (const op of bulk.operations) {
    const bucket = categorizeOp(op.status);
    if (bucket === "active") active.push(op);
    else if (bucket === "completed") completed.push(op);
    else if (bucket === "failed") failed.push(op);
    else queued.push(op);
  }

  return (
    <div style={{ marginBottom: "16px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
        <s-stack direction="inline" gap="base" align-items="center">
          <s-text type="strong">Bulk API</s-text>
          {bulk.done ? (
            <s-badge tone="success">Complete</s-badge>
          ) : (
            <s-badge tone="info">{bulk.status || "Running"}</s-badge>
          )}
          {bulk.error && <s-badge tone="critical">Error</s-badge>}
        </s-stack>
        <s-text color="subdued">
          {bulk.completed}/{bulk.total} products &middot; {rate.toFixed(1)}/sec &middot; {formatElapsed(elapsed)}
          {etaSeconds !== null && <> &middot; ETA ~{formatElapsed(etaSeconds)}</>}
        </s-text>
      </div>

      {/*
        Aggregate bar: shows total products created across all ops as one
        solid bar. With 20+ ops the segmented version was visually noisy
        and the tiny slivers weren't meaningful anyway — the real per-op
        story is told by the Active section below.
      */}
      <div style={{
        height: "8px",
        borderRadius: "4px",
        backgroundColor: "var(--p-color-bg-surface-secondary, #e4e5e7)",
        overflow: "hidden",
      }}>
        <div
          style={{
            height: "100%",
            width: `${bulk.total > 0 ? Math.min(100, (bulk.completed / bulk.total) * 100) : 0}%`,
            backgroundColor: "#4CAF50",
            transition: disableTransitions ? "none" : "width 0.3s ease",
          }}
        />
      </div>

      {/* Active ops — full detail with per-op progress strip. Capped at
          MAX_BULK_OPS (5) so this section never gets unwieldy. */}
      {active.length > 0 && (
        <div style={{ marginTop: "12px" }}>
          <div style={{ marginBottom: "6px" }}>
            <s-text type="strong" color="subdued">
              Active ({active.length})
            </s-text>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: `repeat(${active.length}, minmax(0, 1fr))`, gap: "8px" }}>
            {active.map((op) => {
              const color = BULK_OP_COLORS[op.index % BULK_OP_COLORS.length];
              const pct = op.total > 0 ? Math.min(100, (op.completed / op.total) * 100) : 0;
              return (
                <div
                  key={op.index}
                  style={{
                    padding: "8px 10px",
                    background: "rgba(0, 0, 0, 0.03)",
                    borderRadius: 6,
                    borderLeft: `3px solid ${color}`,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                    <s-text type="strong">#{op.index + 1}</s-text>
                    <s-text color="subdued">
                      {op.completed.toLocaleString()} / {op.total.toLocaleString()}
                    </s-text>
                  </div>
                  <div style={{
                    height: 4,
                    borderRadius: 2,
                    backgroundColor: "rgba(0, 0, 0, 0.08)",
                    overflow: "hidden",
                  }}>
                    <div style={{
                      height: "100%",
                      width: `${pct}%`,
                      backgroundColor: color,
                      transition: disableTransitions ? "none" : "width 0.3s ease",
                    }} />
                  </div>
                  <s-text color="subdued">{op.status.toLowerCase()}</s-text>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Queued section — only a count is useful here (they haven't run yet
          so there's no ID to show and no work to credit). */}
      {queued.length > 0 && (
        <div style={{ marginTop: "12px" }}>
          <s-stack direction="inline" gap="small-200" align-items="center">
            <s-badge tone="neutral">Queued ({queued.length})</s-badge>
            <s-text color="subdued">
              {queued.length} chunk{queued.length === 1 ? "" : "s"} waiting to start
            </s-text>
          </s-stack>
        </div>
      )}

      {/* Done section — one compact row per finished op showing the op #,
          its Shopify operation id, how many products it wrote, and its
          duration. Enough detail to trace back to a specific bulk op on
          the Shopify side without flooding the viewport. */}
      {completed.length > 0 && (
        <div style={{ marginTop: "12px" }}>
          <div style={{ marginBottom: "6px" }}>
            <s-text type="strong" color="subdued">
              Done ({completed.length}) ·{" "}
              {completed.reduce((sum, op) => sum + op.completed, 0).toLocaleString()} products total
            </s-text>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: `repeat(${completed.length}, minmax(0, 1fr))`, gap: "6px" }}>
            {completed.map((op) => {
              const color = BULK_OP_COLORS[op.index % BULK_OP_COLORS.length];
              const shortId = op.operationId
                ? op.operationId.replace("gid://shopify/BulkOperation/", "#")
                : `#${op.index + 1}`;
              const durationMs =
                op.shopifyCreatedAt && op.shopifyCompletedAt
                  ? new Date(op.shopifyCompletedAt).getTime() -
                    new Date(op.shopifyCreatedAt).getTime()
                  : op.finishedAt && op.startedAt
                    ? op.finishedAt - op.startedAt
                    : 0;
              return (
                <div
                  key={op.index}
                  style={{
                    padding: "6px 10px",
                    background: "rgba(76, 175, 80, 0.08)",
                    borderRadius: 6,
                    borderLeft: `3px solid ${color}`,
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "8px",
                    }}
                  >
                    <s-text type="strong">#{op.index + 1}</s-text>
                    <s-text>
                      {op.completed.toLocaleString()}
                      {durationMs > 0 && (
                        <s-text color="subdued"> · {formatElapsed(durationMs / 1000)}</s-text>
                      )}
                    </s-text>
                  </div>
                  <div
                    style={{
                      fontFamily:
                        "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                      fontSize: "0.75rem",
                      color: "var(--p-color-text-subdued, #6d7175)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={shortId}
                  >
                    {shortId}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Failed section — similar layout to Done but tinted red, with the
          error string if we have one so the user can see what went wrong. */}
      {failed.length > 0 && (
        <div style={{ marginTop: "12px" }}>
          <div style={{ marginBottom: "6px" }}>
            <s-text type="strong" color="subdued">
              Failed ({failed.length})
            </s-text>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: `repeat(${failed.length}, minmax(0, 1fr))`, gap: "6px" }}>
            {failed.map((op) => {
              const shortId = op.operationId
                ? op.operationId.replace("gid://shopify/BulkOperation/", "#")
                : `#${op.index + 1}`;
              return (
                <div
                  key={op.index}
                  style={{
                    padding: "6px 10px",
                    background: "rgba(237, 37, 78, 0.08)",
                    borderRadius: 6,
                    borderLeft: "3px solid rgb(237, 37, 78)",
                  }}
                >
                  <s-stack direction="inline" gap="small-200" align-items="center">
                    <s-text type="strong">#{op.index + 1}</s-text>
                    <s-text color="subdued">{shortId}</s-text>
                    <div style={{ flex: 1 }} />
                    <s-text color="subdued">
                      {op.completed.toLocaleString()} / {op.total.toLocaleString()}
                    </s-text>
                  </s-stack>
                  {op.error && (
                    <s-text color="subdued">{op.error}</s-text>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function BenchmarkProgress({ data, onCancel, isCanceling, onRefresh, isRefreshing, disableTransitions = false }: BenchmarkProgressProps) {
  const elapsed = ((data.done ? Math.max(
    data.sync.finishedAt || 0,
    data.bulk.finishedAt || 0,
  ) : Date.now()) - data.startedAt) / 1000;

  const isQuery = data.type === "queries";
  const unitLabel = isQuery ? "products" : "products";

  return (
    <>
      <s-section heading="Test Running">
        <s-paragraph>
          {isQuery ? (
            <>
              Exporting{" "}
              {data.queryFilterRange ? (
                <>
                  products created between{" "}
                  <s-text type="strong">
                    {new Date(data.queryFilterRange.start).toLocaleString()}
                  </s-text>{" "}
                  and{" "}
                  <s-text type="strong">
                    {new Date(data.queryFilterRange.end).toLocaleString()}
                  </s-text>
                </>
              ) : (
                "every product in the store"
              )}
              . Sync paginates through the <code>products</code> connection;
              bulk runs a single server-side query.
              {data.queryIncludeVariants === false && (
                <> Variants are excluded from the field selection.</>
              )}
            </>
          ) : (
            <>
              Creating <s-text type="strong">{data.config.productCount} products</s-text> with{" "}
              {data.config.variantsPerProduct} variant(s) each. Both methods running simultaneously.
              {data.productTag && (
                <>
                  {" "}Every product is tagged{" "}
                  <span style={{ display: "inline-flex", verticalAlign: "middle" }}>
                    <s-badge>{data.productTag}</s-badge>
                  </span>{" "}
                  so cleanup can find them all even if you cancel.
                </>
              )}
            </>
          )}
        </s-paragraph>

        <div style={{ marginTop: "16px" }}>
          <ProgressBar
            label="Sync API"
            completed={data.sync.completed}
            total={data.sync.total}
            done={data.sync.done}
            startedAt={data.sync.startedAt}
            finishedAt={data.sync.finishedAt}
            color="#2196F3"
            errors={data.sync.errors}
            concurrency={isQuery ? undefined : data.sync.concurrency}
            throttles={data.sync.throttles}
            pointsConsumed={data.sync.pointsConsumed}
            restoreRate={data.sync.restoreRate}
            avgCost={data.sync.avgCost}
            unitLabel={unitLabel}
            disableTransition={disableTransitions}
          />
          {data.bulk.operations.length > 1 ? (
            <BulkSegmentedProgress data={data} disableTransitions={disableTransitions} />
          ) : (
            <ProgressBar
              label="Bulk API"
              completed={data.bulk.completed}
              total={data.bulk.total}
              done={data.bulk.done}
              startedAt={data.bulk.startedAt}
              finishedAt={data.bulk.finishedAt}
              color="#4CAF50"
              status={data.bulk.status}
              errors={data.bulk.error ? 1 : 0}
              unitLabel={unitLabel}
              disableTransition={disableTransitions}
            />
          )}
        </div>

        {data.bulk.error && (
          <s-banner tone="critical" heading="Bulk Operation Error">
            {data.bulk.error}
          </s-banner>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <s-text color="subdued">
            Total elapsed: {formatElapsed(elapsed)}
            {!data.done && " — polling every 2s"}
          </s-text>
          <s-stack direction="inline" gap="base">
            {onRefresh && !data.done && (
              <s-button
                variant="tertiary"
                onClick={onRefresh}
                {...(isRefreshing ? { loading: true } : {})}
              >
                Refresh Status
              </s-button>
            )}
            {onCancel && !data.done && (
              <s-button
                variant="tertiary"
                tone="critical"
                onClick={onCancel}
                {...(isCanceling ? { loading: true } : {})}
              >
                Cancel Test
              </s-button>
            )}
          </s-stack>
        </div>
      </s-section>

      <s-section heading={`Products ${isQuery ? "Exported" : "Imported"} Over Time`}>
        <TimelineChart
          data={data.timeline}
          totalProducts={data.config.productCount}
          yAxisLabel={`Products ${isQuery ? "Exported" : "Imported"}`}
          live={!data.sync.done || !data.bulk.done}
        />
      </s-section>
    </>
  );
}
