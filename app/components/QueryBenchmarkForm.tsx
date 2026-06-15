import { useCallback, useMemo, useState, lazy, Suspense } from "react";
import {
  BULK_OPERATION_RUN_QUERY,
  PRODUCTS_PAGINATED_QUERY,
  buildProductsBulkQuery,
} from "../lib/graphql/mutations";
// Lazy-loaded so prism-react-renderer (~136 KB) isn't blocking the form's
// first render. The preview only lives at the bottom of the page.
const QueryPreview = lazy(() =>
  import("./QueryPreview").then((m) => ({ default: m.QueryPreview })),
);

interface QueryScope {
  label: string;
  /**
   * `null` means "All products"; otherwise an ISO 8601 `{ start, end }` window
   * drawn from a past mutation test's run timestamps. Used as a `created_at:`
   * filter — broader than the per-run tag (any non-test products created in
   * that window also match) but materially faster on Shopify's index.
   */
  dateRange: { start: string; end: string } | null;
  count: number;
}

interface QueryBenchmarkFormProps {
  onSubmit: (options: {
    dateRange: { start: string; end: string } | null;
    includeVariants: boolean;
  }) => void;
  isLoading: boolean;
  /**
   * When true, the Run button is disabled. Used to block starting a new
   * test while another long-running job (e.g. a store-wide delete) is in
   * flight.
   */
  disabled?: boolean;
  /**
   * Options for what to export. Always includes "All products"; additional
   * entries are recent mutation tests whose window still has live products.
   * Empty array means the loader couldn't reach Shopify — we still render
   * a usable form, just without counts.
   */
  scopes: QueryScope[];
}

/**
 * Sync-path page size for the query test. Always Shopify's max (250) — the
 * goal is sync-vs-bulk, not "sync at handicapped page sizes", so we don't
 * expose this as a knob.
 */
const SYNC_QUERY_PAGE_SIZE = 250;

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

export function QueryBenchmarkForm({
  onSubmit,
  isLoading,
  disabled = false,
  scopes,
}: QueryBenchmarkFormProps) {
  // Ensure "All products" is always available even if the loader couldn't
  // reach Shopify — keeps the form functional in degraded networks.
  const effectiveScopes: QueryScope[] = scopes.length
    ? scopes
    : [{ label: "All products", dateRange: null, count: 0 }];
  const [scopeIndex, setScopeIndex] = useState(0);
  const [includeVariants, setIncludeVariants] = useState(true);

  const selectedScope = effectiveScopes[scopeIndex] ?? effectiveScopes[0]!;
  const dateRange = selectedScope.dateRange;

  // Bulk query and variables shown in the preview reflect the current form
  // selections so the displayed code matches what we'll actually submit.
  const previewBulkQuery = useMemo(
    () => buildProductsBulkQuery({
      createdAtRange: dateRange ?? undefined,
      includeVariants,
    }),
    [dateRange, includeVariants],
  );
  const previewBulkVars = useMemo(
    () => JSON.stringify({ query: previewBulkQuery }, null, 2),
    [previewBulkQuery],
  );
  const previewSyncVars = useMemo(
    () => JSON.stringify(
      {
        first: SYNC_QUERY_PAGE_SIZE,
        after: null,
        query: dateRange
          ? `created_at:>='${dateRange.start}' created_at:<='${dateRange.end}'`
          : null,
        includeVariants,
      },
      null,
      2,
    ),
    [dateRange, includeVariants],
  );

  const handleRun = useCallback(() => {
    onSubmit({ dateRange, includeVariants });
  }, [onSubmit, dateRange, includeVariants]);

  return (
    <>
      <s-section heading="Test Configuration">
        <s-paragraph>
          Export products from your store using both the{" "}
          <s-text type="strong">paginated GraphQL query</s-text> and a{" "}
          <s-text type="strong">bulk query operation</s-text>. Both paths pull
          the same field selection — so the comparison is apples-to-apples.
        </s-paragraph>

        <s-select
          label="What to export"
          name="scope"
          value={String(scopeIndex)}
          onInput={(e: any) => {
            const val = parseInt(e.target?.value, 10);
            if (!isNaN(val)) setScopeIndex(val);
          }}
        >
          {effectiveScopes.map((s, i) => (
            <s-option key={i} value={String(i)}>
              {s.label} ({s.count.toLocaleString()} {s.count === 1 ? "product" : "products"})
            </s-option>
          ))}
        </s-select>

        <div>
          <s-checkbox
            label="Include variants"
            checked={includeVariants || undefined}
            onChange={(e: any) => setIncludeVariants(!!e.target?.checked)}
          />
          <div style={{ paddingLeft: "28px", marginTop: "-4px" }}>
            <s-text color="subdued">
              Variants are the heaviest field on the product node. Turn off to
              compare smaller payloads.
            </s-text>
          </div>
        </div>

        <div style={{ marginTop: "16px" }}>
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
                      Submits one <code>bulkOperationRunQuery</code> with the
                      full field selection, then polls until the JSONL result
                      is ready. Bypasses the standard rate limit entirely —
                      Shopify walks the whole connection server-side and
                      streams the output to a signed URL we download at the
                      end.
                    </div>
                    <div>
                      One server-side call to{" "}
                      <code>admin.graphql(...)</code> with the query string
                      passed as an argument.
                    </div>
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
                        The <code>query</code> string argument — reflects your
                        current selections.
                      </>
                    ),
                    code: previewBulkVars,
                  },
                  {
                    label: "Query string we send as the `query` argument",
                    language: "graphql",
                    code: previewBulkQuery,
                  },
                ],
              },
              {
                label: "Synchronous GraphQL API",
                tone: "info",
                caption: (
                  <>
                    <div style={{ marginBottom: "8px" }}>
                      Paginates through the <code>products</code> connection
                      with the full field selection. The rate controller
                      measures <code>actualQueryCost</code> from each response
                      and adapts concurrency to aim for the full point budget
                      per second — not a fixed requests-per-second cap, since
                      every page has a different cost.
                    </div>
                    <div>
                      Called in a loop from the server:{" "}
                      <code>{`admin.graphql(query, { variables: { first, after } })`}</code>
                    </div>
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
                    caption: <>Paging parameters plus the current filter selections.</>,
                    code: previewSyncVars,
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
