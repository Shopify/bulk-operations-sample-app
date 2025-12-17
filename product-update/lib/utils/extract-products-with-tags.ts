/**
 * Product Extraction Utility with Tags
 *
 * Extracts product IDs and their existing tags from the store using bulk operations.
 * Used before bulk updates to preserve existing tags when adding new ones.
 */

import type { ShopifyAuth } from "../auth.js";
import type { BulkOperationManager } from "../bulk-operations/index.js";

/**
 * Build GraphQL query to extract products with tags, optionally filtered by tag
 */
function buildProductsWithTagsQuery(filterTag?: string): string {
  const queryFilter = filterTag ? `(query: "tag:${filterTag}")` : "";
  return `
{
  products${queryFilter} {
    edges {
      node {
        __typename
        id
        tags
      }
    }
  }
}
`;
}

interface ProductNode {
  id: string;
  tags: string[];
}

interface BulkQueryResult {
  __typename?: string;
  id?: string;
  tags?: string[];
  [key: string]: unknown;
}

export interface ExtractProductsOptions {
  shop: string;
  tag?: string;
  onProgress?: (count: number) => void;
}

export interface ProductWithTags {
  id: string;
  tags: string[];
}

export interface ExtractProductsResult {
  products: ProductWithTags[];
  productCount: number;
}

/**
 * Parse JSONL bulk operation results and extract products with tags
 */
async function* parseProductsWithTags(url: string): AsyncIterable<ProductWithTags> {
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
          const parsed = JSON.parse(trimmed) as BulkQueryResult;

          // Only yield products with their tags
          if (parsed.__typename === "Product" && parsed.id) {
            yield {
              id: parsed.id,
              tags: parsed.tags ?? [],
            };
          }
        } catch (error) {
          console.warn(`Failed to parse line: ${trimmed.substring(0, 100)}`);
        }
      }
    }

    // Process any remaining data in buffer
    if (buffer.trim()) {
      try {
        const parsed = JSON.parse(buffer.trim()) as BulkQueryResult;
        if (parsed.__typename === "Product" && parsed.id) {
          yield {
            id: parsed.id,
            tags: parsed.tags ?? [],
          };
        }
      } catch (error) {
        console.warn(`Failed to parse final line: ${buffer.substring(0, 100)}`);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Extract products with their existing tags from store
 */
export async function extractProductsWithTags(
  auth: ShopifyAuth,
  bulkOps: BulkOperationManager,
  options: ExtractProductsOptions
): Promise<ExtractProductsResult> {
  const { shop, tag, onProgress } = options;

  // Build query with optional tag filter
  const query = buildProductsWithTagsQuery(tag);

  // Run bulk query to get products with tags (all or filtered by tag)
  const result = await bulkOps.runBulkQuery(shop, query, {
    pollInterval: 2000
  });

  if (!result.success || !result.url) {
    const errorMsg = result.success ? "No results URL" : "Query failed";
    throw new Error(`Failed to extract products with tags: ${errorMsg}`);
  }

  // Parse and collect products with tags
  const products: ProductWithTags[] = [];

  for await (const product of parseProductsWithTags(result.url)) {
    products.push(product);

    if (onProgress && products.length % 100 === 0) {
      onProgress(products.length);
    }
  }

  // Final progress callback
  if (onProgress) {
    onProgress(products.length);
  }

  return {
    products,
    productCount: products.length,
  };
}
