import { TimelineChart } from "./TimelineChart";

interface BenchmarkResultsData {
  config: { productCount: number; variantsPerProduct: number };
  startedAt: number;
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
    operations: Array<{
      index: number;
      operationId?: string;
      status: string;
      completed: number;
      total: number;
      startedAt: number;
      finishedAt?: number;
      error?: string;
      shopifyCreatedAt?: string;
      shopifyCompletedAt?: string;
    }>;
  };
  timeline: Array<{
    timestamp: number;
    syncCompleted: number;
    bulkCompleted: number;
    bulkOps?: number[];
  }>;
}

interface BenchmarkResultsProps {
  data: BenchmarkResultsData;
  onReset?: () => void;
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return `${minutes}m ${remaining.toFixed(1)}s`;
}

export { type BenchmarkResultsData };

export function BenchmarkResults({ data, onReset }: BenchmarkResultsProps) {
  const syncDuration = (data.sync.finishedAt || Date.now()) - data.sync.startedAt;
  const bulkDuration = (data.bulk.finishedAt || Date.now()) - data.bulk.startedAt;
  const syncRate = syncDuration > 0 ? (data.sync.completed / (syncDuration / 1000)) : 0;
  const bulkRate = bulkDuration > 0 ? (data.bulk.completed / (bulkDuration / 1000)) : 0;

  const speedup = syncDuration > 0 && bulkDuration > 0
    ? syncDuration / bulkDuration
    : 0;

  const bulkWon = bulkDuration < syncDuration;
  const winner = bulkWon ? "Bulk Operations" : "Sync API";
  const speedupDisplay = speedup > 1
    ? `${speedup.toFixed(1)}x`
    : speedup > 0
      ? `${(1 / speedup).toFixed(1)}x`
      : "N/A";

  return (
    <>
      {data.bulk.error ? (
        <s-banner tone="warning" heading="Benchmark completed with errors">
          The Bulk Operations encountered an error: {data.bulk.error}.
          The Sync API results are still valid.
        </s-banner>
      ) : (
        <s-banner
          tone={bulkWon ? "success" : "info"}
          heading={`${winner} wins! ${speedupDisplay} faster`}
        >
          {bulkWon
            ? `Bulk Operations completed ${data.config.productCount} products in ${formatDuration(bulkDuration)} ` +
              `vs ${formatDuration(syncDuration)} for Sync API. ` +
              `That's ${speedup.toFixed(1)}x faster — and this gap grows significantly with larger product counts.`
            : `Sync API was faster for this batch size. Try a larger product count to see Bulk Operations shine.`}
        </s-banner>
      )}

      <s-section heading="Results">
        <s-table variant="auto">
          <s-table-header-row>
            <s-table-header list-slot="primary">Metric</s-table-header>
            <s-table-header list-slot="labeled">Sync API</s-table-header>
            <s-table-header list-slot="labeled">Bulk Operations</s-table-header>
          </s-table-header-row>
          <s-table-body>
            <s-table-row>
              <s-table-cell>Products Created</s-table-cell>
              <s-table-cell>{data.sync.completed}</s-table-cell>
              <s-table-cell>{data.bulk.completed}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Total Time</s-table-cell>
              <s-table-cell>{formatDuration(syncDuration)}</s-table-cell>
              <s-table-cell>{formatDuration(bulkDuration)}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Products / Second</s-table-cell>
              <s-table-cell>{syncRate.toFixed(2)}</s-table-cell>
              <s-table-cell>{bulkRate.toFixed(2)}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Errors</s-table-cell>
              <s-table-cell>{data.sync.errors}</s-table-cell>
              <s-table-cell>{data.bulk.error ? "1" : "0"}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Concurrency</s-table-cell>
              <s-table-cell>{data.sync.avgConcurrency || data.sync.concurrency} avg</s-table-cell>
              <s-table-cell>{data.bulk.operations.length}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Throttle Events</s-table-cell>
              <s-table-cell>{data.sync.throttles}</s-table-cell>
              <s-table-cell>—</s-table-cell>
            </s-table-row>
          </s-table-body>
        </s-table>
      </s-section>

      {data.bulk.operations.length > 0 && (
        <s-section heading="Bulk Operations Breakdown">
          <s-table variant="auto">
            <s-table-header-row>
              <s-table-header list-slot="primary">Operation</s-table-header>
              <s-table-header list-slot="labeled">Status</s-table-header>
              <s-table-header list-slot="labeled">Products</s-table-header>
              <s-table-header list-slot="labeled">Duration</s-table-header>
              <s-table-header list-slot="labeled">Rate</s-table-header>
              <s-table-header list-slot="labeled">Error</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.bulk.operations.map((op) => {
                const opDuration = op.shopifyCreatedAt && op.shopifyCompletedAt
                  ? new Date(op.shopifyCompletedAt).getTime() - new Date(op.shopifyCreatedAt).getTime()
                  : op.finishedAt && op.startedAt
                    ? op.finishedAt - op.startedAt
                    : 0;
                const opRate = opDuration > 0
                  ? (op.completed / (opDuration / 1000)).toFixed(2)
                  : "—";
                const shortId = op.operationId
                  ? op.operationId.replace("gid://shopify/BulkOperation/", "#")
                  : `#${op.index + 1}`;
                return (
                  <s-table-row key={op.index}>
                    <s-table-cell>
                      <s-text type="strong">{shortId}</s-text>
                    </s-table-cell>
                    <s-table-cell>
                      <s-badge tone={op.status === "COMPLETED" ? "success" : op.status === "RUNNING" ? "info" : op.error ? "critical" : "warning" as any}>
                        {op.status}
                      </s-badge>
                    </s-table-cell>
                    <s-table-cell>{op.completed} / {op.total}</s-table-cell>
                    <s-table-cell>{opDuration > 0 ? formatDuration(opDuration) : "—"}</s-table-cell>
                    <s-table-cell>{opRate}{opRate !== "—" ? "/s" : ""}</s-table-cell>
                    <s-table-cell>{op.error || "—"}</s-table-cell>
                  </s-table-row>
                );
              })}
            </s-table-body>
          </s-table>
        </s-section>
      )}

      <s-section heading="Products Created Over Time">
        <TimelineChart
          data={data.timeline}
          totalProducts={data.config.productCount}
        />
      </s-section>

      {onReset && (
        <div style={{ marginTop: "16px" }}>
          <s-button variant="primary" onClick={onReset}>
            Run Another Benchmark
          </s-button>
        </div>
      )}
    </>
  );
}
