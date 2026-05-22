import { lazy, Suspense } from "react";
import {
  BULK_OPERATION_RUN_QUERY,
  PRODUCTS_BULK_QUERY,
  PRODUCTS_PAGINATED_QUERY,
} from "../lib/graphql/mutations";
import { BenchmarkTypeToggle } from "./BenchmarkTypeToggle";

// Lazy-loaded so prism-react-renderer (~136 KB) isn't blocking the form's
// first render. The preview only lives at the bottom of the page.
const QueryPreview = lazy(() =>
  import("./QueryPreview").then((m) => ({ default: m.QueryPreview })),
);

interface QueryBenchmarkFormProps {
  onSubmit: () => void;
  isLoading: boolean;
  /**
   * When true, the Run button is disabled. Used to block starting a new
   * test while another long-running job (e.g. a store-wide delete) is in
   * flight.
   */
  disabled?: boolean;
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

/** Variables we pass to `bulkOperationRunQuery`. */
const BULK_QUERY_VARS = JSON.stringify(
  {
    query: "{ products { edges { node { id title ... } } } }",
  },
  null,
  2,
);

export function QueryBenchmarkForm({
  onSubmit,
  isLoading,
  disabled = false,
}: QueryBenchmarkFormProps) {
  return (
    <>
      <BenchmarkTypeToggle benchmarkType="queries" />
      <s-section heading="Test Configuration">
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
            onClick={onSubmit}
            {...(isLoading ? { loading: true } : {})}
            {...(disabled ? { disabled: true } : {})}
          >
            Run Test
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
