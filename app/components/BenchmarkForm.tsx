import { useState, useCallback, useMemo } from "react";
import {
  MAX_BULK_OPS,
  BULK_FULL_PARALLELISM_THRESHOLD,
  VARIANTS_PER_PRODUCT_CHOICES,
  recommendedOperationsCount,
} from "../lib/product-generator";

type BenchmarkType = "mutations" | "queries";

interface BenchmarkFormProps {
  benchmarkType: BenchmarkType;
  onSubmit: (
    productCount: number,
    variantsPerProduct: number,
    operationsCount: number,
    autoCleanup: boolean,
    extras?: { queryPageSize?: number },
  ) => void;
  isLoading: boolean;
  /**
   * When true, the Run button is disabled. Used to block starting a new
   * benchmark while another long-running job (e.g. a store-wide delete) is
   * in flight.
   */
  disabled?: boolean;
}

const QUERY_PAGE_SIZE_CHOICES = [50, 100, 150, 200, 250] as const;

export function BenchmarkForm({
  benchmarkType,
  onSubmit,
  isLoading,
  disabled = false,
}: BenchmarkFormProps) {
  const isQuery = benchmarkType === "queries";

  // Mutation-specific state
  const [productCount, setProductCount] = useState(25);
  const [variantsPerProduct, setVariantsPerProduct] = useState(1);
  const [operationsOverride, setOperationsOverride] = useState<number | null>(null);
  const [autoCleanup, setAutoCleanup] = useState(false);

  // Query-specific state
  const [queryPageSize, setQueryPageSize] = useState<number>(250);

  const recommendedOps = useMemo(
    () => recommendedOperationsCount(productCount),
    [productCount],
  );

  // Effective ops: use override if set, else recommendation. When the
  // recommendation is already at the max, hide the slider — there's nothing
  // useful to override.
  const showSlider = productCount < BULK_FULL_PARALLELISM_THRESHOLD;
  const effectiveOps = showSlider
    ? (operationsOverride ?? recommendedOps)
    : MAX_BULK_OPS;

  const perOp = Math.ceil(productCount / effectiveOps);
  const recommendedPerOp = Math.ceil(productCount / recommendedOps);

  const handleRun = useCallback(() => {
    if (isQuery) {
      // Query benchmarks don't use productCount / variants / bulk-op sharding.
      // We pass zero placeholders where the server doesn't need them, and
      // thread the page size through the extras bag.
      onSubmit(0, 0, 1, false, { queryPageSize });
    } else {
      onSubmit(productCount, variantsPerProduct, effectiveOps, autoCleanup);
    }
  }, [
    isQuery,
    onSubmit,
    productCount,
    variantsPerProduct,
    effectiveOps,
    autoCleanup,
    queryPageSize,
  ]);

  if (isQuery) {
    return (
      <>
        <s-section heading="Benchmark Configuration">
          <s-paragraph>
            Export every product in your store using both the{" "}
            <s-text type="strong">paginated GraphQL query</s-text> and a{" "}
            <s-text type="strong">bulk query operation</s-text>. Both paths pull
            the same rich field selection — description, SEO, tags, variants,
            metafields, and media — so the comparison is apples-to-apples.
          </s-paragraph>

          <s-stack direction="inline" gap="base" align-items="end">
            <div style={{ flex: 1, minWidth: "200px" }}>
              <s-select
                label="Page size (sync path)"
                name="queryPageSize"
                value={String(queryPageSize)}
                details={
                  queryPageSize === 250
                    ? "Shopify's maximum — fewest round-trips"
                    : "Smaller pages = lower cost per query, more round-trips"
                }
                onInput={(e: any) => {
                  const val = parseInt(e.target?.value, 10);
                  if (!isNaN(val)) setQueryPageSize(val);
                }}
              >
                {QUERY_PAGE_SIZE_CHOICES.map((n) => (
                  <s-option key={n} value={String(n)}>
                    {n} products / page
                  </s-option>
                ))}
              </s-select>
            </div>
          </s-stack>
        </s-section>

        <s-section heading="How it works">
          <s-box padding="base" background="subdued" border-radius="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base" align-items="center">
                <s-badge tone="info">Sync API</s-badge>
                <s-text>
                  Paginates through the <code>products</code> connection
                  <code> {queryPageSize}</code> at a time with the full field
                  selection. The rate controller measures{" "}
                  <code>actualQueryCost</code> from each response and adapts
                  concurrency to aim for the full point budget per second —
                  not a fixed requests-per-second cap, since every page has a
                  different cost.
                </s-text>
              </s-stack>
              <s-divider />
              <s-stack direction="inline" gap="base" align-items="center">
                <s-badge tone="success">Bulk API</s-badge>
                <s-text>
                  Submits one <code>bulkOperationRunQuery</code> with the same
                  field selection, then polls until the JSONL result is ready.
                  Bypasses the standard rate limit entirely — Shopify walks
                  the whole connection server-side and streams the output to
                  a signed URL we download at the end.
                </s-text>
              </s-stack>
            </s-stack>
          </s-box>

          <div style={{ marginTop: "16px" }}>
            <s-button
              variant="primary"
              onClick={handleRun}
              {...(isLoading ? { loading: true } : {})}
              {...(disabled ? { disabled: true } : {})}
            >
              Run Benchmark
            </s-button>
          </div>
        </s-section>
      </>
    );
  }

  // --- Mutation form (default) -------------------------------------------

  return (
    <>
      <s-section heading="Benchmark Configuration">
        <s-paragraph>
          Create products using both the <s-text type="strong">Synchronous GraphQL API</s-text> and{" "}
          <s-text type="strong">Bulk Operations API</s-text> simultaneously, then compare
          performance in real time. Products are created as drafts with the{" "}
          <s-badge>benchmark-test</s-badge> tag for easy cleanup.
        </s-paragraph>

        <s-stack direction="inline" gap="base" align-items="end">
          <div style={{ flex: 1, minWidth: "200px" }}>
            <s-number-field
              label="Products to create"
              name="productCount"
              value={String(productCount)}
              min={1}
              step={25}
              onInput={(e: any) => {
                const val = parseInt(e.target?.value, 10);
                if (!isNaN(val) && val >= 1) {
                  setProductCount(val);
                  // Reset override whenever the product count changes so the
                  // recommendation re-applies by default.
                  setOperationsOverride(null);
                }
              }}
            />
          </div>
          <div style={{ flex: 1, minWidth: "200px" }}>
            <s-select
              label="Variants per product"
              name="variantsPerProduct"
              value={String(variantsPerProduct)}
              details={
                variantsPerProduct >= 20
                  ? `Creates ${variantsPerProduct.toLocaleString()} variants per product — heavier per-product work`
                  : undefined
              }
              onInput={(e: any) => {
                const val = parseInt(e.target?.value, 10);
                if (!isNaN(val)) setVariantsPerProduct(val);
              }}
            >
              {VARIANTS_PER_PRODUCT_CHOICES.map((n) => (
                <s-option key={n} value={String(n)}>
                  {n === 1 ? "1 (default variant only)" : `${n} variants`}
                </s-option>
              ))}
            </s-select>
          </div>
        </s-stack>

        <s-box padding="base" background="subdued" border-radius="base">
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="base" align-items="center">
              <s-text type="strong">Concurrent bulk operations</s-text>
              <s-badge tone={operationsOverride === null ? "success" : "info"}>
                {operationsOverride === null ? "Recommended" : "Overridden"}
              </s-badge>
            </s-stack>

            {showSlider ? (
              <>
                <s-stack direction="inline" gap="base" align-items="center">
                  <div style={{ flex: 1 }}>
                    <input
                      type="range"
                      min={1}
                      max={MAX_BULK_OPS}
                      step={1}
                      value={effectiveOps}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10);
                        // If the user slides back to the recommendation, clear
                        // the override flag so the badge reads "Recommended".
                        setOperationsOverride(val === recommendedOps ? null : val);
                      }}
                      style={{ width: "100%" }}
                      aria-label="Number of concurrent bulk operations"
                    />
                  </div>
                  <div style={{ minWidth: "72px", textAlign: "right" }}>
                    <s-text type="strong">
                      {effectiveOps} op{effectiveOps === 1 ? "" : "s"}
                    </s-text>
                  </div>
                  {operationsOverride !== null && (
                    <s-button
                      variant="tertiary"
                      onClick={() => setOperationsOverride(null)}
                    >
                      Reset
                    </s-button>
                  )}
                </s-stack>

                <s-text color="subdued">
                  <s-text type="strong">Recommended: {recommendedOps} operation{recommendedOps === 1 ? "" : "s"}</s-text>{" "}
                  (~{recommendedPerOp.toLocaleString()} products per operation)
                </s-text>

                {operationsOverride !== null && operationsOverride !== recommendedOps && (
                  <s-stack direction="inline" gap="small-200" align-items="center">
                    <s-badge tone="warning">Likely slower</s-badge>
                    <s-text color="subdued">
                      Your choice: {effectiveOps} operation{effectiveOps === 1 ? "" : "s"} of{" "}
                      ~{perOp.toLocaleString()} products each
                    </s-text>
                  </s-stack>
                )}
              </>
            ) : (
              <s-text color="subdued">
                <s-text type="strong">Using all {MAX_BULK_OPS} operations</s-text>{" "}
                (~{perOp.toLocaleString()} products each). This is the maximum Shopify allows
                to run in parallel for an app, and at this batch size it's the fastest option.
              </s-text>
            )}

            <s-divider />

            <s-text color="subdued">
              <s-text type="strong">Why this number?</s-text> Shopify can run a handful of bulk
              operations in parallel for an app, but there's a sweet spot for how to split
              the work. Using too few operations leaves parallelism on the table; splitting
              into too many small batches adds coordination overhead and each batch ends up
              processing a smaller share of work internally. The recommendation balances both
              for the product count you entered — you can still override it to compare.
            </s-text>
          </s-stack>
        </s-box>
      </s-section>

      <s-section heading="How it works">
        <s-stack direction="block" gap="base">
          <s-box padding="base" background="subdued" border-radius="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base" align-items="center">
                <s-badge tone="info">Sync API</s-badge>
                <s-text>Fires parallel <code>productCreate</code> mutations with adaptive
                concurrency aimed at the full point budget per second (measured from{" "}
                <code>actualQueryCost</code> in each response). Starts at 80 concurrent requests.</s-text>
              </s-stack>
              <s-divider />
              <s-stack direction="inline" gap="base" align-items="center">
                <s-badge tone="success">Bulk API</s-badge>
                <s-text>
                  Uploads a JSONL file, then runs <code>bulkOperationRunMutation</code>.
                  Bypasses rate limits — Shopify processes the entire batch server-side.
                  This run will use <s-text type="strong">{effectiveOps} concurrent operation{effectiveOps === 1 ? "" : "s"}</s-text>
                  {" "}of ~{perOp.toLocaleString()} products each.
                </s-text>
              </s-stack>
            </s-stack>
          </s-box>
        </s-stack>

        <s-divider />

        <s-box padding="base" background="subdued" border-radius="base">
          <s-stack direction="block" gap="small-200">
            <s-checkbox
              label="Auto-delete products when benchmark completes"
              checked={autoCleanup || undefined}
              onChange={(e: any) => setAutoCleanup(!!e.target?.checked)}
            />
            <s-text color="subdued">
              When enabled, a background bulk operation will delete every
              product created by this benchmark (sync + bulk) once the run
              finishes. You can also trigger cleanup later from the
              <s-link href="/app/benchmarks"> Benchmark History</s-link> page.
            </s-text>
          </s-stack>
        </s-box>

        <div style={{ marginTop: "16px" }}>
          <s-button
            variant="primary"
            onClick={handleRun}
            {...(isLoading ? { loading: true } : {})}
            {...(disabled ? { disabled: true } : {})}
          >
            Run Benchmark
          </s-button>
        </div>
      </s-section>
    </>
  );
}
