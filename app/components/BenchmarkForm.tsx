import { useState, useCallback, useMemo, lazy, Suspense } from "react";
import {
  MAX_BULK_OPS,
  BULK_FULL_PARALLELISM_THRESHOLD,
  BULK_MAX_BYTES_PER_CHUNK,
  VARIANTS_PER_PRODUCT_CHOICES,
  recommendedOperationsCount,
  planBenchmarkChunks,
} from "../lib/product-generator";
import {
  BULK_OPERATION_RUN_MUTATION,
  BULK_OPERATION_RUN_QUERY,
  PRODUCTS_BULK_QUERY,
  PRODUCTS_PAGINATED_QUERY,
  PRODUCT_CREATE,
  PRODUCT_CREATE_BULK_MUTATION,
} from "../lib/graphql/mutations";
// Lazy-loaded so prism-react-renderer (~136 KB of JS + embedded themes and
// language defs) isn't blocking the form's first render. The preview only
// lives at the bottom of the page — users see the inputs immediately and
// the syntax-highlighted preview streams in a tick later.
const QueryPreview = lazy(() =>
  import("./QueryPreview").then((m) => ({ default: m.QueryPreview })),
);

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

/**
 * Sync-path page size for the query benchmark. Always Shopify's max (250)
 * — the goal of the benchmark is sync-vs-bulk, not "sync at handicapped
 * page sizes", so we don't expose this as a knob.
 */
const SYNC_QUERY_PAGE_SIZE = 250;

/** Shopify's hard staged-upload size cap for `bulkOperationRunMutation`. */
const SHOPIFY_BULK_FILE_LIMIT_BYTES = 100 * 1024 * 1024;

/**
 * Compact byte formatter for the plan preview — keeps stat tiles short:
 * formatBytes(2_000_000_000) -> "1.86 GB".
 */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/**
 * One stat tile in the bulk operation plan preview — label, big value,
 * optional small hint stacked vertically. Plain CSS rather than nested
 * `s-stack`s because we want a consistent compact grid alignment.
 */
function PlanStat({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
      <s-text color="subdued">{label}</s-text>
      <s-text type="strong">{value}</s-text>
      {hint && <s-text color="subdued">{hint}</s-text>}
    </div>
  );
}

/**
 * Placeholder shown while prism-react-renderer downloads. Roughly the
 * same height as the real preview so the page layout doesn't jump when
 * the lazy chunk finishes loading.
 */
function QueryPreviewSkeleton() {
  return (
    <s-box
      padding="base"
      background="subdued"
      border-radius="base"
      min-block-size="320px"
    >
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">Loading GraphQL preview…</s-text>
      </s-stack>
    </s-box>
  );
}

/**
 * Example variables payload for the sync `productCreate` mutation. Shows
 * the full field shape we push on every request — title, descriptionHtml,
 * SEO, productOptions, 11 metafields. Abbreviated for readability (the
 * actual generator varies the content per product).
 */
const PRODUCT_CREATE_SAMPLE_VARS = JSON.stringify(
  {
    product: {
      title: "Lightweight Running Shoes — Obsidian (A100)",
      descriptionHtml: "<h2>Lightweight Running Shoes</h2>\n<p>...</p>",
      vendor: "StrideForce Athletics",
      productType: "Running Shoes",
      tags: [
        "benchmark-test",
        "benchmark-demo",
        "running-shoes",
        "lightweight",
        "spring-2026",
      ],
      status: "DRAFT",
      giftCard: false,
      seo: {
        title: "Lightweight Running Shoes — StrideForce Athletics",
        description: "Engineered for the long run.",
      },
      productOptions: [
        {
          name: "Size",
          values: [{ name: "US 8" }, { name: "US 9" }, { name: "US 10" }],
        },
        {
          name: "Color",
          values: [{ name: "Obsidian" }, { name: "Arctic White" }],
        },
      ],
      metafields: [
        { namespace: "custom", key: "material", type: "single_line_text_field", value: "Engineered mesh" },
        { namespace: "custom", key: "origin_country", type: "single_line_text_field", value: "United States" },
        { namespace: "custom", key: "weight_grams", type: "number_integer", value: "340" },
        { namespace: "custom", key: "warranty_months", type: "number_integer", value: "24" },
        { namespace: "custom", key: "sustainability_score", type: "number_integer", value: "78" },
        { namespace: "custom", key: "launch_date", type: "date", value: "2026-03-15" },
        { namespace: "custom", key: "care_instructions", type: "multi_line_text_field", value: "Hand-wash with..." },
        { namespace: "custom", key: "dimensions", type: "json", value: '{"length_mm":280,"width_mm":110,"height_mm":95}' },
        { namespace: "custom", key: "use_cases", type: "list.single_line_text_field", value: '["road-running","trail"]' },
        { namespace: "custom", key: "seasons", type: "list.single_line_text_field", value: '["ss26"]' },
        { namespace: "custom", key: "highlights", type: "list.single_line_text_field", value: '["28mm heel stack","..."]' },
      ],
    },
  },
  null,
  2,
);

/**
 * Example JSONL payload we upload for the bulk path. Each line is one
 * `ProductCreateInput` wrapped in `{ input: ... }`. Shopify replays the
 * mutation once per line server-side.
 */
const BULK_MUTATION_JSONL_SAMPLE = [
  JSON.stringify({ input: { title: "Lightweight Running Shoes — Obsidian (A100)", vendor: "StrideForce Athletics", productType: "Running Shoes", status: "DRAFT" } }),
  JSON.stringify({ input: { title: "Small-Batch Coffee — Coarse (B101)", vendor: "Summit Roasters Co.", productType: "Coffee", status: "DRAFT" } }),
  JSON.stringify({ input: { title: "Expedition-Ready Backpack — Canyon Red (C102)", vendor: "Trailhead Gear", productType: "Backpack", status: "DRAFT" } }),
  "... one JSON line per product ...",
].join("\n");

/** Variables we pass to `bulkOperationRunMutation`. */
const BULK_MUTATION_VARS = JSON.stringify(
  {
    mutation: "mutation productCreate($input: ProductCreateInput!) { productCreate(product: $input) { product { id title } userErrors { field message } } }",
    stagedUploadPath: "tmp/1234567890/bulk/abc123/products.jsonl",
  },
  null,
  2,
);

/** Variables we pass to `bulkOperationRunQuery`. */
const BULK_QUERY_VARS = JSON.stringify(
  {
    query: "{ products { edges { node { id title ... } } } }",
  },
  null,
  2,
);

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

  // Real plan the server will execute. For large runs, the file-size cap
  // forces more chunks than `effectiveOps` (e.g. 500k products against the
  // 95 MB packing target produces ~20 chunks regardless of the slider).
  // We render this plan in the preview box so the user isn't surprised when
  // they see 20 ops on the progress page after picking "5".
  const plan = useMemo(
    () => planBenchmarkChunks(productCount, variantsPerProduct, effectiveOps),
    [productCount, variantsPerProduct, effectiveOps],
  );
  const totalOps = plan.chunks.length;
  const concurrentOps = Math.min(MAX_BULK_OPS, totalOps);
  const queuedOps = Math.max(0, totalOps - MAX_BULK_OPS);
  const avgPerOpBytes = totalOps > 0 ? plan.estimatedTotalBytes / totalOps : 0;
  const avgPerOpProducts =
    totalOps > 0 ? Math.ceil(productCount / totalOps) : 0;
  // "File-size split": the file-size cap forced more ops than the user (or
  // recommendation) would have picked. Worth flagging because otherwise
  // the slider can look like it has no effect.
  const fileSizeDriven = totalOps > effectiveOps;

  const handleRun = useCallback(() => {
    if (isQuery) {
      // Query benchmarks don't use productCount / variants / bulk-op sharding.
      // We pass zero placeholders where the server doesn't need them; the
      // server defaults page size to 250 when no override is sent.
      onSubmit(0, 0, 1, false);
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
  ]);

  /**
   * Shared header with a type toggle. Switching benchmark type is wired to
   * the URL (loader re-reads `?type=`), so we just navigate rather than
   * lifting a type-setting callback into the parent.
   */
  const typeToggle = (
    <s-section heading={
      isQuery ? "Bulk Query Benchmark" : "Bulk Mutation Benchmark"
    }>
      <s-stack direction="inline" gap="base" align-items="center">
        <s-text color="subdued">Running:</s-text>
        {isQuery ? (
          <s-badge tone="success">Queries — read</s-badge>
        ) : (
          <s-badge tone="info">Mutations — write</s-badge>
        )}
        <div style={{ flex: 1 }} />
        <s-button
          variant="tertiary"
          href={isQuery ? "/app/run?type=mutations" : "/app/run?type=queries"}
        >
          {isQuery ? "Switch to Mutations" : "Switch to Queries"}
        </s-button>
        <s-button variant="tertiary" href="/app">
          ← Back
        </s-button>
      </s-stack>
    </s-section>
  );

  if (isQuery) {
    return (
      <>
        {typeToggle}
        <s-section heading="Benchmark Configuration">
          <s-paragraph>
            Export every product in your store using both the{" "}
            <s-text type="strong">paginated GraphQL query</s-text> and a{" "}
            <s-text type="strong">bulk query operation</s-text>. Both paths pull
            the same rich field selection — description, SEO, tags, variants,
            metafields, and media — so the comparison is apples-to-apples.
          </s-paragraph>

          {/* No knobs to expose here — the bulk path has no useful tuning,
              and we always run sync at Shopify's max page size (250) so we
              don't artificially slow it down. */}
          <div style={{ marginTop: "8px" }}>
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

        <s-section heading="How it works">
          <s-box padding="base" background="subdued" border-radius="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base" align-items="center">
                <s-badge tone="info">Sync API</s-badge>
                <s-text>
                  Paginates through the <code>products</code> connection with
                  the full field selection. The rate controller measures{" "}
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
            <Suspense fallback={<QueryPreviewSkeleton />}>
            <QueryPreview
              heading="GraphQL operations we'll run"
              blocks={[
                {
                  label: "Sync",
                  tone: "info",
                  caption: (
                    <>
                      Called in a loop from the server:{" "}
                      <code>{`admin.graphql(query, { variables: { first, after } })`}</code>
                    </>
                  ),
                  samples: [
                    {
                      label: "Query",
                      language: "graphql",
                      code: PRODUCTS_PAGINATED_QUERY,
                    },
                    {
                      label: "Variables",
                      language: "json",
                      caption: <>Paging parameters for each page of the export.</>,
                      code: JSON.stringify(
                        { first: SYNC_QUERY_PAGE_SIZE, after: null },
                        null,
                        2,
                      ),
                    },
                  ],
                },
                {
                  label: "Bulk",
                  tone: "success",
                  caption: (
                    <>
                      One server-side call:{" "}
                      <code>bulkOperationRunQuery</code> with the query string
                      passed as an argument; Shopify walks the whole
                      connection server-side and streams JSONL to a signed
                      URL we download when it completes.
                    </>
                  ),
                  samples: [
                    {
                      label: "Outer mutation",
                      language: "graphql",
                      caption: (
                        <>
                          What we send to <code>admin.graphql(...)</code>.
                        </>
                      ),
                      code: BULK_OPERATION_RUN_QUERY,
                    },
                    {
                      label: "Variables",
                      language: "json",
                      caption: (
                        <>
                          The <code>query</code> string argument — the full
                          value is shown below.
                        </>
                      ),
                      code: BULK_QUERY_VARS,
                    },
                    {
                      label: "Query string we send as the `query` argument",
                      language: "graphql",
                      code: PRODUCTS_BULK_QUERY,
                    },
                  ],
                },
              ]}
            />
            </Suspense>
          </div>
        </s-section>
      </>
    );
  }

  // --- Mutation form (default) -------------------------------------------

  return (
    <>
      {typeToggle}
      <s-section heading="Benchmark Configuration">
        <s-paragraph>
          Create products using both the <s-text type="strong">Synchronous GraphQL API</s-text> and{" "}
          <s-text type="strong">Bulk Operations API</s-text> simultaneously, then compare
          performance in real time. Products are created as drafts and stamped
          with two tags — a shared{" "}
          <span style={{ display: "inline-flex", verticalAlign: "middle" }}>
            <s-badge>benchmark-test</s-badge>
          </span>{" "}
          tag plus a unique per-run tag like{" "}
          <span style={{ display: "inline-flex", verticalAlign: "middle" }}>
            <s-badge>benchmark-abc12345</s-badge>
          </span>{" "}
          — so cleanup can find every product this run created, even if you
          cancel mid-flight.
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

        {/* Bulk operation plan — derived from inputs + slider, always visible.
            This is the source of truth for what will actually happen on the
            server: the slider below influences this plan but doesn't always
            win (the file-size cap can force more ops). */}
        <s-box padding="base" background="subdued" border-radius="base">
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small-200" align-items="center">
              <s-text type="strong">Bulk operation plan</s-text>
              {fileSizeDriven && (
                <s-badge tone="info">File-size split</s-badge>
              )}
            </s-stack>
            <div
              style={{
                display: "grid",
                gridTemplateColumns:
                  "repeat(auto-fit, minmax(140px, 1fr))",
                gap: "16px",
              }}
            >
              <PlanStat
                label="Total payload"
                value={formatBytes(plan.estimatedTotalBytes)}
                hint={`${productCount.toLocaleString()} products × ~${formatBytes(
                  plan.estimatedTotalBytes / Math.max(1, productCount),
                )}/line`}
              />
              <PlanStat
                label="Bulk operations"
                value={`${totalOps}`}
                hint={
                  totalOps === 1
                    ? "runs alone"
                    : queuedOps > 0
                      ? `${concurrentOps} run in parallel, ${queuedOps} queue`
                      : `all ${totalOps} run in parallel`
                }
              />
              <PlanStat
                label="Per operation"
                value={`~${avgPerOpProducts.toLocaleString()} products`}
                hint={`~${formatBytes(avgPerOpBytes)} JSONL`}
              />
            </div>
            <s-text color="subdued">
              Each file is packed as full as possible up to{" "}
              <s-text type="strong">
                {formatBytes(BULK_MAX_BYTES_PER_CHUNK)}
              </s-text>
              {" "}— a small safety margin under Shopify's hard{" "}
              {formatBytes(SHOPIFY_BULK_FILE_LIMIT_BYTES)} per-operation
              cap.
              {totalOps > 1 && (
                <>
                  {" "}Splitting into {totalOps} files keeps every upload
                  under the cap while letting Shopify run up to{" "}
                  {MAX_BULK_OPS} of them in parallel.
                </>
              )}
              {queuedOps > 0 && (
                <>
                  {" "}The first {concurrentOps} start immediately;
                  the remaining {queuedOps} are generated and uploaded
                  automatically as earlier ops finish.
                </>
              )}
              {fileSizeDriven && queuedOps === 0 && (
                <>
                  {" "}Your selected {effectiveOps} op
                  {effectiveOps === 1 ? "" : "s"} would have exceeded the
                  per-file cap, so the planner bumped it up to {totalOps}.
                </>
              )}
            </s-text>
          </s-stack>
        </s-box>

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

        {/* Primary action lives in the Configuration section so it's
            directly under the inputs instead of buried beneath the
            How-It-Works + GraphQL preview block. */}
        <div style={{ marginTop: "24px" }}>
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
                  This run will fire{" "}
                  <s-text type="strong">
                    {totalOps} bulk operation{totalOps === 1 ? "" : "s"}
                  </s-text>
                  {" "}of ~{avgPerOpProducts.toLocaleString()} products each
                  {queuedOps > 0
                    ? ` (${concurrentOps} in parallel, ${queuedOps} queued)`
                    : totalOps > 1
                      ? " (all in parallel)"
                      : ""}
                  . See the plan preview above for the exact split.
                </s-text>
              </s-stack>
            </s-stack>
          </s-box>
        </s-stack>

        <div style={{ marginTop: "16px" }}>
          <Suspense fallback={<QueryPreviewSkeleton />}>
          <QueryPreview
            heading="GraphQL operations we'll run"
            blocks={[
              {
                label: "Sync",
                tone: "info",
                caption: (
                  <>
                    Called once per product from the server:{" "}
                    <code>{`admin.graphql(query, { variables: { product } })`}</code>
                  </>
                ),
                samples: [
                  {
                    label: "Mutation",
                    language: "graphql",
                    code: PRODUCT_CREATE,
                  },
                  {
                    label: "Variables (one example product)",
                    language: "json",
                    caption: (
                      <>
                        The generator produces a unique payload per product
                        with 11 metafields, full SEO, and up to 100 variants.
                      </>
                    ),
                    code: PRODUCT_CREATE_SAMPLE_VARS,
                  },
                ],
              },
              {
                label: "Bulk",
                tone: "success",
                caption: (
                  <>
                    Three steps: (1){" "}
                    <code>stagedUploadsCreate</code> to reserve a signed
                    upload URL, (2) <code>POST</code> the JSONL file to that
                    URL, (3) <code>bulkOperationRunMutation</code> pointing at
                    the uploaded path — Shopify replays the mutation server
                    side, once per JSONL line.
                  </>
                ),
                samples: [
                  {
                    label: "Outer mutation",
                    language: "graphql",
                    caption: (
                      <>
                        What we send to <code>admin.graphql(...)</code> after
                        the JSONL upload finishes.
                      </>
                    ),
                    code: BULK_OPERATION_RUN_MUTATION,
                  },
                  {
                    label: "Variables",
                    language: "json",
                    caption: (
                      <>
                        The <code>mutation</code> string (shown below) plus
                        the staged upload path we got from{" "}
                        <code>stagedUploadsCreate</code>.
                      </>
                    ),
                    code: BULK_MUTATION_VARS,
                  },
                  {
                    label: "Mutation string we send as the `mutation` argument",
                    language: "graphql",
                    code: PRODUCT_CREATE_BULK_MUTATION,
                  },
                  {
                    label: "JSONL file uploaded to the staged path",
                    language: "json",
                    caption: (
                      <>
                        One JSON line per product — Shopify runs the mutation
                        above once for each line, using the object as <code>$input</code>.
                      </>
                    ),
                    code: BULK_MUTATION_JSONL_SAMPLE,
                  },
                ],
              },
            ]}
          />
          </Suspense>
        </div>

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
      </s-section>
    </>
  );
}
