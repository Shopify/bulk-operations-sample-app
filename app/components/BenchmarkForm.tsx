import { useState, useCallback } from "react";

interface BenchmarkFormProps {
  onSubmit: (productCount: number, variantsPerProduct: number) => void;
  isLoading: boolean;
}

export function BenchmarkForm({ onSubmit, isLoading }: BenchmarkFormProps) {
  const [productCount, setProductCount] = useState(25);
  const [variantsPerProduct, setVariantsPerProduct] = useState(1);

  const handleRun = useCallback(() => {
    onSubmit(productCount, variantsPerProduct);
  }, [onSubmit, productCount, variantsPerProduct]);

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
                if (!isNaN(val) && val >= 1) setProductCount(val);
              }}
            />
          </div>
          <div style={{ flex: 1, minWidth: "200px" }}>
            <s-select
              label="Variants per product"
              name="variantsPerProduct"
              value={String(variantsPerProduct)}
              onInput={(e: any) => {
                const val = parseInt(e.target?.value, 10);
                if (!isNaN(val)) setVariantsPerProduct(val);
              }}
            >
              <s-option value="1">1 (default variant only)</s-option>
              <s-option value="2">2 variants</s-option>
              <s-option value="3">3 variants</s-option>
              <s-option value="5">5 variants</s-option>
            </s-select>
          </div>
        </s-stack>
      </s-section>

      <s-section heading="How it works">
        <s-stack direction="block" gap="base">
          <s-box padding="base" background="subdued" border-radius="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base" align-items="center">
                <s-badge tone="info">Sync API</s-badge>
                <s-text>Fires parallel <code>productCreate</code> mutations with adaptive
                concurrency, maximizing the 1,000 point rate limit bucket (~10 pts/mutation,
                50 pts/sec restore). Starts at 80 concurrent requests.</s-text>
              </s-stack>
              <s-divider />
              <s-stack direction="inline" gap="base" align-items="center">
                <s-badge tone="success">Bulk API</s-badge>
                <s-text>Uploads a JSONL file, then runs <code>bulkOperationRunMutation</code>.
                Bypasses rate limits — Shopify processes the entire batch server-side.</s-text>
              </s-stack>
            </s-stack>
          </s-box>
        </s-stack>

        <div style={{ marginTop: "16px" }}>
          <s-button
            variant="primary"
            onClick={handleRun}
            {...(isLoading ? { loading: true } : {})}
          >
            Run Benchmark
          </s-button>
        </div>
      </s-section>
    </>
  );
}
