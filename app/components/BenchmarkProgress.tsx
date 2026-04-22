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
}

interface BenchmarkData {
  config: { productCount: number; variantsPerProduct: number; queryPageSize?: number };
  type?: "mutations" | "queries";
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
}


function BulkSegmentedProgress({ data }: { data: BenchmarkData }) {
  const { bulk } = data;
  const elapsed = ((bulk.finishedAt || Date.now()) - bulk.startedAt) / 1000;
  const rate = elapsed > 0 ? bulk.completed / elapsed : 0;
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
        </s-text>
      </div>
      {/* Segmented progress bar — each op gets a colored segment */}
      <div style={{
        height: "8px",
        borderRadius: "4px",
        backgroundColor: "var(--p-color-bg-surface-secondary, #e4e5e7)",
        overflow: "hidden",
        display: "flex",
      }}>
        {bulk.operations.map((op) => {
          const segmentPercent = bulk.total > 0 ? (op.completed / bulk.total) * 100 : 0;
          return (
            <div
              key={op.index}
              style={{
                height: "100%",
                width: `${segmentPercent}%`,
                backgroundColor: BULK_OP_COLORS[op.index % BULK_OP_COLORS.length],
                transition: "width 0.3s ease",
              }}
            />
          );
        })}
      </div>
      {/* Per-op legend */}
      <div style={{ marginTop: "8px", display: "flex", gap: "12px", flexWrap: "wrap" }}>
        {bulk.operations.map((op) => {
          const color = BULK_OP_COLORS[op.index % BULK_OP_COLORS.length];
          return (
            <div key={op.index} style={{ display: "flex", alignItems: "center", gap: "4px" }}>
              <div style={{
                width: "10px",
                height: "10px",
                borderRadius: "2px",
                backgroundColor: color,
                flexShrink: 0,
              }} />
              <s-text>#{op.index + 1}: {op.completed}/{op.total}</s-text>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function BenchmarkProgress({ data, onCancel, isCanceling, onRefresh, isRefreshing }: BenchmarkProgressProps) {
  const elapsed = ((data.done ? Math.max(
    data.sync.finishedAt || 0,
    data.bulk.finishedAt || 0,
  ) : Date.now()) - data.startedAt) / 1000;

  const isQuery = data.type === "queries";
  const unitLabel = isQuery ? "products" : "products";

  return (
    <>
      <s-section heading="Benchmark Running">
        <s-paragraph>
          {isQuery ? (
            <>
              Exporting every product in the store. Sync paginates{" "}
              <s-text type="strong">
                {data.config.queryPageSize ?? 250}
              </s-text>{" "}
              products at a time; bulk runs a single server-side query.
            </>
          ) : (
            <>
              Creating <s-text type="strong">{data.config.productCount} products</s-text> with{" "}
              {data.config.variantsPerProduct} variant(s) each. Both methods running simultaneously.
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
            concurrency={data.sync.concurrency}
            throttles={data.sync.throttles}
            pointsConsumed={data.sync.pointsConsumed}
            restoreRate={data.sync.restoreRate}
            unitLabel={unitLabel}
          />
          {data.bulk.operations.length > 1 ? (
            <BulkSegmentedProgress data={data} />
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
            {!data.done && " — polling every 1s"}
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
                Cancel Benchmark
              </s-button>
            )}
          </s-stack>
        </div>
      </s-section>

      <s-section heading="Products Created Over Time">
        <TimelineChart
          data={data.timeline}
          totalProducts={data.config.productCount}
        />
      </s-section>
    </>
  );
}
