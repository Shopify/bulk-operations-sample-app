/**
 * Extract Variant IDs Utility
 *
 * Extracts all variant IDs from products in the store using bulk operations.
 * Returns variant IDs with their parent product IDs for bulk updates.
 */

import type { ShopifyAuth } from "../auth.js";
import type { BulkOperationManager } from "../bulk-operations/index.js";
import { writeFile } from "node:fs/promises";

export interface VariantInfo {
  variantId: string;
  productId: string;
  price: string;
}

export interface ExtractVariantsResult {
  variantCount: number;
  variants: VariantInfo[];
  outputFile?: string;
}

/**
 * Build GraphQL query to extract variants, optionally filtered by tag
 */
function buildExtractVariantsQuery(tag?: string): string {
  // Build query filter: if tag provided, filter by tag, otherwise just status:active
  const queryFilter = tag ? `tag:${tag}` : "status:active";

  return `
{
  products(query: "${queryFilter}") {
    edges {
      node {
        __typename
        id
        variants(first: 100) {
          edges {
            node {
              __typename
              id
              price
            }
          }
        }
      }
    }
  }
}
`;
}

/**
 * Parse JSONL bulk operation results and extract variant IDs
 */
async function parseVariants(url: string): Promise<VariantInfo[]> {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Failed to fetch bulk operation results: ${response.statusText}`);
  }

  if (!response.body) {
    throw new Error("Response body is null");
  }

  const stream = response.body;
  const reader = stream.getReader();
  const decoder = new TextDecoder();

  let buffer = "";
  const variants: VariantInfo[] = [];
  let currentProductId: string | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      // Process complete lines
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? ""; // Keep the last incomplete line in the buffer

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }

        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;

          // Track current product
          if (parsed.__typename === "Product" && parsed.id) {
            currentProductId = parsed.id as string;
          }
          // Collect variants for current product
          else if (parsed.__typename === "ProductVariant" && parsed.id) {
            if (currentProductId) {
              variants.push({
                variantId: parsed.id as string,
                productId: currentProductId,
                price: (parsed.price as string) || "0.00"
              });
            }
          }
        } catch (error) {
          console.warn(`Failed to parse line: ${trimmed.substring(0, 100)}`);
        }
      }
    }

    // Process any remaining data in buffer
    if (buffer.trim()) {
      try {
        const parsed = JSON.parse(buffer.trim()) as Record<string, unknown>;
        if (parsed.__typename === "ProductVariant" && parsed.id && currentProductId) {
          variants.push({
            variantId: parsed.id as string,
            productId: currentProductId,
            price: (parsed.price as string) || "0.00"
          });
        }
      } catch (error) {
        console.warn(`Failed to parse final line: ${buffer.substring(0, 100)}`);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return variants;
}

/**
 * Extract all variant IDs from products in the store
 */
export async function extractVariantIds(
  auth: ShopifyAuth,
  bulkOps: BulkOperationManager,
  options: {
    shop: string;
    outputFile?: string;
    tag?: string;
    onProgress?: (count: number) => void;
  }
): Promise<ExtractVariantsResult> {
  // Build query with optional tag filter
  const query = buildExtractVariantsQuery(options.tag);

  // Run bulk query to get products with variants (all or filtered by tag)
  const result = await bulkOps.runBulkQuery(options.shop, query, {
    pollInterval: 2000
  });

  if (!result.success || !result.url) {
    const errorMsg = result.success ? "No results URL" : "Query failed";
    throw new Error(`Failed to extract variant IDs: ${errorMsg}`);
  }

  // Parse and collect variants
  const variants = await parseVariants(result.url);

  // Report progress
  if (options.onProgress) {
    options.onProgress(variants.length);
  }

  // Optionally save to file
  if (options.outputFile) {
    const content = variants.map(v => JSON.stringify(v)).join("\n");
    await writeFile(options.outputFile, content, "utf-8");
  }

  return {
    variantCount: variants.length,
    variants,
    outputFile: options.outputFile,
  };
}

/**
 * Load variant IDs from a file
 */
export async function loadVariantIds(filePath: string): Promise<VariantInfo[]> {
  const { readFile } = await import("node:fs/promises");
  const content = await readFile(filePath, "utf-8");

  return content
    .split("\n")
    .filter(line => line.trim())
    .map(line => JSON.parse(line) as VariantInfo);
}
