/**
 * Product Loader
 *
 * Utilities for loading product IDs from files and splitting them
 * between different benchmark methods.
 */

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

/**
 * Split product IDs result
 */
export interface SplitProducts {
  bulkProducts: string[];
  syncProducts: string[];
}

/**
 * Load all product IDs from file for bulk operations
 *
 * @param filePath - Path to file containing product IDs (one per line)
 * @returns Object with all products assigned to bulk operations
 */
export async function loadAndSplitProducts(filePath: string): Promise<SplitProducts> {
  const fileStream = createReadStream(filePath, "utf-8");
  const rl = createInterface({ input: fileStream });

  const productIds: string[] = [];

  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed) {
      productIds.push(trimmed);
    }
  }

  // All products go to bulk operations
  // syncProducts is kept for backwards compatibility but will be simulated
  return { bulkProducts: productIds, syncProducts: [] };
}

/**
 * Load all product IDs from file without splitting
 *
 * @param filePath - Path to file containing product IDs (one per line)
 * @returns Array of product IDs
 */
export async function loadProductIds(filePath: string): Promise<string[]> {
  const fileStream = createReadStream(filePath, "utf-8");
  const rl = createInterface({ input: fileStream });

  const productIds: string[] = [];

  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed) {
      productIds.push(trimmed);
    }
  }

  return productIds;
}
