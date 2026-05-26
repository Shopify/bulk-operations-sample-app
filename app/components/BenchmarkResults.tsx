import { TimelineChart } from "./TimelineChart";

interface BenchmarkResultsData {
  /**
   * Kind of benchmark. Drives copy throughout the results view so a query
   * run reads as "exported" and a mutation run as "imported". Optional for
   * back-compat with older DB rows that predate the type column — those
   * default to "mutations".
   */
  type?: "mutations" | "queries";
  config: { productCount: number; variantsPerProduct: number; queryPageSize?: number };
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
    /** Optional rate-limit telemetry — present on live data, may be absent
     *  on older DB rows that predate these fields. */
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
    /**
     * JSONL rows the bulk op marked COMPLETED but whose `productCreate` came
     * back with non-empty `userErrors` (e.g. handle collisions). Subtracted
     * from `completed` so the count reflects rows that actually produced
     * a product.
     */
    userErrors?: number;
    /** Up to 5 deduplicated userError messages for surfacing in the UI. */
    userErrorSamples?: string[];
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
  /** Fires when the user clicks "Replay". Parent is responsible for
   *  swapping in `<BenchmarkReplay>` in place of `<BenchmarkResults>`. */
  onReplay?: () => void;
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return `${minutes}m ${remaining.toFixed(1)}s`;
}

export { type BenchmarkResultsData };

export function BenchmarkResults({ data, onReset, onReplay }: BenchmarkResultsProps) {
  const syncDuration = (data.sync.finishedAt || Date.now()) - data.sync.startedAt;
  const bulkDuration = (data.bulk.finishedAt || Date.now()) - data.bulk.startedAt;
  const syncRate = syncDuration > 0 ? (data.sync.completed / (syncDuration / 1000)) : 0;
  const bulkRate = bulkDuration > 0 ? (data.bulk.completed / (bulkDuration / 1000)) : 0;

  // A benchmark is only a fair comparison if both paths processed
  // materially the same amount of work. If sync paginated 170k products
  // while bulk exported 382k (because sync aborted mid-paginate), the
  // timings aren't apples-to-apples. We cap the tolerance at 5%.
  const maxCount = Math.max(data.sync.completed, data.bulk.completed);
  const minCount = Math.min(data.sync.completed, data.bulk.completed);
  const mismatchRatio = maxCount > 0 ? (maxCount - minCount) / maxCount : 0;
  const MISMATCH_TOLERANCE = 0.05;
  const hasMismatch = maxCount > 0 && mismatchRatio > MISMATCH_TOLERANCE;
  const bothRanSomeWork = data.sync.completed > 0 && data.bulk.completed > 0;
  // Both paths processed comparable work — the table below is meaningful.
  const comparisonValid = bothRanSomeWork && !hasMismatch && !data.bulk.error;

  const isQuery = data.type === "queries";
  // Drives every "products created / imported / exported" label in this
  // view. Queries export data (read), mutations import data (write).
  const verbPast = isQuery ? "exported" : "imported";
  const verbPastTitle = isQuery ? "Exported" : "Imported";
  const objectVerbed = isQuery ? "Products exported" : "Products imported";
  const perSecondLabel = "Products / Second";

  // One-line context shown inside the banner so the user always knows
  // whether they're looking at a read (query export) or write (mutation
  // import) run, without needing a separate floating badge above it.
  const kindContext = isQuery
    ? "Query test — exported every product using both APIs"
    : "Mutation test — created products using both APIs";

  return (
    <>
      {data.bulk.error && !hasMismatch ? (
        <s-banner tone="warning" heading="Test completed with errors">
          <s-paragraph>
            <s-text color="subdued">{kindContext}.</s-text>
          </s-paragraph>
          <s-paragraph>
            The Bulk Operations encountered an error: {data.bulk.error}. The
            Sync API results are still valid.
          </s-paragraph>
        </s-banner>
      ) : hasMismatch ? (
        // Counts diverged too much for a fair comparison — usually means one
        // of the paths aborted before processing the whole workload. We
        // show the numbers below for reference but refuse to call a winner.
        <s-banner tone="warning" heading="Incomplete comparison — no winner declared">
          <s-paragraph>
            <s-text color="subdued">{kindContext}.</s-text>
          </s-paragraph>
          <s-paragraph>
            Sync {verbPast}{" "}
            <s-text type="strong">{data.sync.completed.toLocaleString()}</s-text> products
            but Bulk Operations {verbPast}{" "}
            <s-text type="strong">{data.bulk.completed.toLocaleString()}</s-text>{" "}
            (a {(mismatchRatio * 100).toFixed(0)}% gap). One of the paths
            finished early, so the timings aren't apples-to-apples.
            {data.bulk.error && <> The error was: {data.bulk.error}</>}
          </s-paragraph>
          <s-paragraph>
            Re-run the test to get a clean comparison.
          </s-paragraph>
        </s-banner>
      ) : !comparisonValid ? (
        <s-banner tone="info" heading="Partial results">
          <s-paragraph>
            <s-text color="subdued">{kindContext}.</s-text>
          </s-paragraph>
          <s-paragraph>
            One or both paths didn't process any work, so there's nothing to
            compare yet.
          </s-paragraph>
        </s-banner>
      ) : null}

      {data.bulk.userErrors !== undefined && data.bulk.userErrors > 0 && (
        // Bulk op was COMPLETED by Shopify but some rows had userErrors on
        // their productCreate (e.g. handle collisions). Surfaced because
        // `bulk.completed` would otherwise have hidden them.
        <s-banner tone="warning" heading={`${data.bulk.userErrors} bulk row${data.bulk.userErrors === 1 ? "" : "s"} rejected by Shopify`}>
          <s-paragraph>
            The bulk operation reported COMPLETED, but {data.bulk.userErrors}{" "}
            of its rows came back with non-empty <code>userErrors</code> — so
            those products were never created. The bulk count below has been
            adjusted to reflect actual creations.
          </s-paragraph>
          {data.bulk.userErrorSamples && data.bulk.userErrorSamples.length > 0 && (
            <s-paragraph>
              <s-text type="strong">Error{data.bulk.userErrorSamples.length === 1 ? "" : "s"}:</s-text>{" "}
              {data.bulk.userErrorSamples.join(" · ")}
            </s-paragraph>
          )}
        </s-banner>
      )}

      <s-section heading="Results">
        <s-table variant="auto">
          <s-table-header-row>
            <s-table-header list-slot="primary">Metric</s-table-header>
            <s-table-header list-slot="labeled">Bulk Operations</s-table-header>
            <s-table-header list-slot="labeled">Sync API</s-table-header>
          </s-table-header-row>
          <s-table-body>
            <s-table-row>
              <s-table-cell>{objectVerbed}</s-table-cell>
              <s-table-cell>{data.bulk.completed.toLocaleString()}</s-table-cell>
              <s-table-cell>{data.sync.completed.toLocaleString()}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Total Time</s-table-cell>
              <s-table-cell>{formatDuration(bulkDuration)}</s-table-cell>
              <s-table-cell>{formatDuration(syncDuration)}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>{perSecondLabel}</s-table-cell>
              <s-table-cell>{bulkRate.toFixed(2)}</s-table-cell>
              <s-table-cell>{syncRate.toFixed(2)}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Errors</s-table-cell>
              <s-table-cell>{data.bulk.error ? "1" : "0"}</s-table-cell>
              <s-table-cell>{data.sync.errors}</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Concurrency</s-table-cell>
              <s-table-cell>{data.bulk.operations.length}</s-table-cell>
              <s-table-cell>{data.sync.avgConcurrency || data.sync.concurrency} avg</s-table-cell>
            </s-table-row>
            <s-table-row>
              <s-table-cell>Throttle Events</s-table-cell>
              <s-table-cell>—</s-table-cell>
              <s-table-cell>{data.sync.throttles}</s-table-cell>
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

      <s-section heading={`Products ${verbPastTitle} Over Time`}>
        <TimelineChart
          data={data.timeline}
          totalProducts={data.config.productCount}
          yAxisLabel={`Products ${verbPastTitle}`}
        />
      </s-section>

      {(onReplay || onReset) && (
        <div style={{ marginTop: "16px" }}>
          <s-stack direction="inline" gap="base">
            {onReplay && data.timeline.length > 1 && (
              <s-button
                variant="secondary"
                onClick={onReplay}
                icon="play-circle"
              >
                Replay test (~10s)
              </s-button>
            )}
            {onReset && (
              <s-button variant="primary" onClick={onReset}>
                Run another Test
              </s-button>
            )}
          </s-stack>
        </div>
      )}
    </>
  );
}
