/**
 * Product ID Extraction Utility
 *
 * Extracts product IDs from the store using bulk operations and saves them to a file.
 * This is used after uploading products to get their IDs for benchmarking.
 */

import { writeFile } from "node:fs/promises";
import type { ShopifyAuth } from "../auth.js";
import type { BulkOperationManager } from "../bulk-operations/index.js";

/**
 * Build GraphQL query to extract product IDs, optionally filtered by tag
 */
function buildProductsQuery(tag?: string): string {
  const queryFilter = tag ? `(query: "tag:${tag}")` : "";
  return `
{
  products${queryFilter} {
    edges {
      node {
        __typename
        id
      }
    }
  }
}
`;
}

interface ProductNode {
  id: string;
}

interface BulkQueryResult {
  __typename?: string;
  id?: string;
  [key: string]: unknown;
}

export interface ExtractOptions {
  shop: string;
  outputFile: string;
  tag?: string;
  onProgress?: (count: number) => void;
}

export interface ExtractResult {
  productCount: number;
  outputFile: string;
}

/**
 * Parse JSONL bulk operation results and extract product IDs
 */
async function* parseProductIds(url: string): AsyncIterable<string> {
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

          // Only yield product IDs (filter out edges/other nodes)
          if (parsed.__typename === "Product" && parsed.id) {
            yield parsed.id;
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
          yield parsed.id;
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
 * Extract product IDs from store and save to file
 */
export async function extractProductIds(
  auth: ShopifyAuth,
  bulkOps: BulkOperationManager,
  options: ExtractOptions
): Promise<ExtractResult> {
  const { shop, outputFile, tag, onProgress } = options;

  // Build query with optional tag filter
  const query = buildProductsQuery(tag);

  // Run bulk query to get products (all or filtered by tag)
  const result = await bulkOps.runBulkQuery(shop, query, {
    pollInterval: 2000
  });

  if (!result.success || !result.url) {
    const errorMsg = result.success ? "No results URL" : "Query failed";
    throw new Error(`Failed to extract product IDs: ${errorMsg}`);
  }

  // Parse and collect product IDs
  const productIds: string[] = [];

  for await (const productId of parseProductIds(result.url)) {
    productIds.push(productId);

    if (onProgress && productIds.length % 100 === 0) {
      onProgress(productIds.length);
    }
  }

  // Save to file (one ID per line)
  await writeFile(outputFile, productIds.join("\n") + "\n", "utf-8");

  // Final progress callback
  if (onProgress) {
    onProgress(productIds.length);
  }

  return {
    productCount: productIds.length,
    outputFile
  };
}
