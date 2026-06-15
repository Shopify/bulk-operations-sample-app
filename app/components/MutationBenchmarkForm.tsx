import { useState, useCallback, useMemo, lazy, Suspense } from "react";
import {
  MAX_BULK_OPS,
  BULK_MAX_BYTES_PER_CHUNK,
  VARIANTS_PER_PRODUCT_CHOICES,
  recommendedOperationsCount,
  planBenchmarkChunks,
} from "../lib/product-generator";
import {
  BULK_OPERATION_RUN_MUTATION,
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

interface MutationBenchmarkFormProps {
  onSubmit: (
    productCount: number,
    variantsPerProduct: number,
    operationsCount: number,
    autoCleanup: boolean,
  ) => void;
  isLoading: boolean;
  /**
   * When true, the Run button is disabled. Used to block starting a new
   * test while another long-running job (e.g. a store-wide delete) is in
   * flight.
   */
  disabled?: boolean;
}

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
        "bulk-ops-test",
        "bulk-ops-demo",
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
    mutation: "mutation BulkOpsSampleAppProductCreate($input: ProductCreateInput!) { productCreate(product: $input) { product { id title } userErrors { field message } } }",
    stagedUploadPath: "tmp/1234567890/bulk/abc123/products.jsonl",
  },
  null,
  2,
);

export function MutationBenchmarkForm({
  onSubmit,
  isLoading,
  disabled = false,
}: MutationBenchmarkFormProps) {
  const [productCount, setProductCount] = useState(50_000);
  const [variantsPerProduct, setVariantsPerProduct] = useState(3);
  const [autoCleanup, setAutoCleanup] = useState(false);

  const recommendedOps = useMemo(
    () => recommendedOperationsCount(productCount),
    [productCount],
  );

  // Real plan the server will execute. For large runs, the file-size cap
  // forces more chunks than `recommendedOps` (e.g. 500k products against
  // the 95 MB packing target produces ~20 chunks regardless). We render
  // this plan in the preview box so the user isn't surprised when they see
  // 20 ops on the progress page.
  const plan = useMemo(
    () => planBenchmarkChunks(productCount, variantsPerProduct, recommendedOps),
    [productCount, variantsPerProduct, recommendedOps],
  );
  const totalOps = plan.chunks.length;
  const concurrentOps = Math.min(MAX_BULK_OPS, totalOps);
  const queuedOps = Math.max(0, totalOps - MAX_BULK_OPS);
  const avgPerOpBytes = totalOps > 0 ? plan.estimatedTotalBytes / totalOps : 0;
  const avgPerOpProducts =
    totalOps > 0 ? Math.ceil(productCount / totalOps) : 0;
  // "File-size split": the file-size cap forced more ops than the
  // recommendation called for. Flagged with a badge in the plan preview.
  const fileSizeDriven = totalOps > recommendedOps;

  const handleRun = useCallback(() => {
    onSubmit(productCount, variantsPerProduct, recommendedOps, autoCleanup);
  }, [onSubmit, productCount, variantsPerProduct, recommendedOps, autoCleanup]);

  return (
    <>
      <s-section heading="Test Configuration">
        <s-paragraph>
          Create products using both the <s-text type="strong">Synchronous GraphQL API</s-text> and{" "}
          <s-text type="strong">Bulk Operations API</s-text> simultaneously, then compare
          performance in real time.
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
                if (!isNaN(val) && val >= 1) setProductCount(val);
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

        {/* Bulk operation plan — derived from the inputs above. The file-size
            cap can push the planner past the recommended op count (flagged
            with a "File-size split" badge), but the recommendation is the
            starting point. */}
        <div style={{ marginTop: "16px" }} />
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
          </s-stack>
        </s-box>

        <s-divider />

        <div>
          <s-checkbox
            label="Auto-delete products when test completes"
            checked={autoCleanup || undefined}
            onChange={(e: any) => setAutoCleanup(!!e.target?.checked)}
          />
          <div style={{ paddingLeft: "28px", marginTop: "-4px" }}>
            <s-text color="subdued">
              You can also clean up later from{" "}
              <s-link href="/app/benchmarks">Test History</s-link>.
            </s-text>
          </div>
        </div>

        <div style={{ marginTop: "24px" }}>
          <s-button
            variant="primary"
            onClick={handleRun}
            {...(isLoading ? { loading: true } : {})}
            {...(disabled ? { disabled: true } : {})}
          >
            Run Test
          </s-button>
        </div>
      </s-section>

      <s-section heading="How it works">
        <Suspense fallback={<QueryPreviewSkeleton />}>
          <QueryPreview
            blocks={[
              {
                label: "Bulk Operations API",
                tone: "success",
                caption: (
                  <>
                    <div style={{ marginBottom: "8px" }}>
                      Uploads a JSONL file, then runs{" "}
                      <code>bulkOperationRunMutation</code>. Bypasses rate
                      limits — Shopify processes the entire batch server-side.
                      This run will fire{" "}
                      <strong>
                        {totalOps} bulk operation{totalOps === 1 ? "" : "s"}
                      </strong>
                      {" "}of ~{avgPerOpProducts.toLocaleString()} products each
                      {queuedOps > 0
                        ? ` (${concurrentOps} in parallel, ${queuedOps} queued)`
                        : totalOps > 1
                          ? " (all in parallel)"
                          : ""}
                      .
                    </div>
                    <div style={{ marginBottom: "8px" }}>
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
                    </div>
                    <div>
                      Three steps: (1) <code>stagedUploadsCreate</code> to
                      reserve a signed upload URL, (2) <code>POST</code> the
                      JSONL file to that URL, (3){" "}
                      <code>bulkOperationRunMutation</code> pointing at the
                      uploaded path — Shopify replays the mutation server side,
                      once per JSONL line.
                    </div>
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
              {
                label: "Synchronous GraphQL API",
                tone: "info",
                caption: (
                  <>
                    <div style={{ marginBottom: "8px" }}>
                      Fires parallel <code>productCreate</code> mutations with
                      adaptive concurrency aimed at the full point budget per
                      second (measured from <code>actualQueryCost</code> in
                      each response). Starts at 80 concurrent requests.
                    </div>
                    <div>
                      Called once per product from the server:{" "}
                      <code>{`admin.graphql(query, { variables: { product } })`}</code>
                    </div>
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
            ]}
          />
        </Suspense>
      </s-section>
    </>
  );
}
