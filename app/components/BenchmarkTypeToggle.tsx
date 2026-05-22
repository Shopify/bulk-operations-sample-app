type BenchmarkType = "mutations" | "queries";

/**
 * Shared header for the test runner pages — shows which test is active and
 * offers one-click switching between Query and Mutation. Switching is wired
 * through the URL (`?type=`) so the loader handles state, not React.
 */
export function BenchmarkTypeToggle({ benchmarkType }: { benchmarkType: BenchmarkType }) {
  const isQuery = benchmarkType === "queries";
  return (
    <s-section heading={isQuery ? "Bulk Query Test" : "Bulk Mutation Test"}>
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
}
