/**
 * Bulk Operations Runner - Production Pattern with Concurrency
 *
 * This demonstrates the recommended pattern for updating products at scale
 * using Shopify's Bulk Operations API with maximum performance optimizations.
 *
 * Use Case: Update thousands of products with tags, metafields, or other attributes
 *
 * Key Benefits:
 * - Splits workload into concurrent chunks (up to 5 parallel operations)
 * - Maximum throughput using Shopify's concurrency limits
 * - Custom bucket count header for speed optimization
 * - No rate limiting concerns
 * - Asynchronous processing on Shopify's infrastructure
 * - Ideal for batch operations and data migrations
 *
 * Performance Optimizations:
 * 1. Chunking: Splits workload into up to 5 chunks for parallel processing
 * 2. Concurrency: Runs multiple bulk operations simultaneously (Shopify limit: 5)
 * 3. Bucket Count: Optional header to control processing speed
 *
 * Pattern Overview:
 * 1. Generate JSONL data with product updates
 * 2. Split into optimal chunks (5 for maximum parallelism)
 * 3. Run concurrent bulkOperationRunMutation calls
 * 4. Poll all operations in parallel for completion
 * 5. Handle results and errors
 *
 * Learn more: https://shopify.dev/docs/api/usage/bulk-operations
 */

import type { BulkOperationManager } from "../bulk-operations/index.js";
import { BulkQueueManager } from "../bulk-queue-manager.js";

/**
 * Product update configuration
 */
export interface ProductUpdates {
  tags?: string[];
  metafields?: Array<{
    namespace: string;
    key: string;
    value: string;
    type: string;
  }>;
}

/**
 * Product with existing tags for merge operations
 */
export interface ProductWithTags {
  id: string;
  tags: string[];
}

/**
 * Bulk operation configuration
 */
export interface BulkRunnerConfig {
  maxConcurrent?: number; // Default: 5 (Shopify's limit)
  bucketCount?: number; // Optional bucket count for speed optimization
  debug?: boolean;
}

/**
 * Bulk operation result
 */
export interface BulkResult {
  success: boolean;
  productsUpdated: number;
  totalTime: number;
  chunksProcessed?: number;
  error?: string;
}

/**
 * Progress callback for tracking bulk operation status
 */
export type ProgressCallback = (progress: {
  status: string;
  productsUpdated: number;
  timestamp: number;
}) => void;

/**
 * Product update mutation for bulk operations
 */
const PRODUCT_UPDATE_MUTATION = `
mutation productUpdate($input: ProductInput!) {
  productUpdate(input: $input) {
    product {
      id
      title
      tags
    }
    userErrors {
      field
      message
    }
  }
}
`;

/**
 * BulkRunner - Optimized implementation of bulk product updates with concurrency
 *
 * This class encapsulates the bulk operations pattern for product updates with
 * maximum performance optimizations including chunking and concurrent operations.
 *
 * Use this as a reference for implementing bulk operations in your own applications.
 */
export class BulkRunner {
  private readonly config: {
    maxConcurrent: number;
    bucketCount?: number;
    debug: boolean;
  };

  constructor(
    private readonly bulkOps: BulkOperationManager,
    config?: BulkRunnerConfig
  ) {
    // Set defaults
    this.config = {
      maxConcurrent: config?.maxConcurrent ?? 5, // Shopify's limit
      bucketCount: config?.bucketCount,
      debug: config?.debug ?? false,
    };
  }

  /**
   * Update multiple products using bulk operations with concurrent processing
   *
   * This method automatically splits the workload into optimal chunks and runs
   * multiple bulk operations in parallel for maximum performance.
   *
   * @param shop - Shop domain (e.g., "your-shop.myshopify.com")
   * @param products - Array of product GIDs OR products with existing tags
   * @param updates - Updates to apply (tags, metafields, etc.)
   * @param onProgress - Optional callback for progress updates
   * @returns Result with success status and metrics
   *
   * @example
   * ```typescript
   * const bulkRunner = new BulkRunner(bulkOps, {
   *   maxConcurrent: 5,      // Run 5 operations in parallel
   *   bucketCount: 25,    // Optional speed optimization
   *   debug: false
   * });
   *
   * // With products and existing tags (tags will be merged)
   * const result = await bulkRunner.updateProducts(
   *   "my-shop.myshopify.com",
   *   [
   *     { id: "gid://shopify/Product/123", tags: ["existing-tag"] },
   *     { id: "gid://shopify/Product/456", tags: ["another-tag"] }
   *   ],
   *   {
   *     tags: ["flash-sale-2025"],  // Will be added to existing tags
   *     metafields: [{
   *       namespace: "custom",
   *       key: "sale_active",
   *       value: "true",
   *       type: "single_line_text_field"
   *     }]
   *   },
   *   (progress) => console.log(`Updated: ${progress.productsUpdated}`)
   * );
   *
   * console.log(`Success: ${result.success}, Updated: ${result.productsUpdated}, Chunks: ${result.chunksProcessed}`);
   * ```
   */
  async updateProducts(
    shop: string,
    products: string[] | ProductWithTags[],
    updates: ProductUpdates,
    onProgress?: ProgressCallback
  ): Promise<BulkResult> {
    const startTime = Date.now();

    try {
      // Step 1: Generate JSONL lines for all products
      const jsonlLines = this.generateJSONLLines(products, updates);

      if (this.config.debug) {
        console.log(`Generated ${jsonlLines.length} JSONL lines for ${products.length} products`);
      }

      // Step 2: Initialize queue manager with config
      const queueManager = new BulkQueueManager(
        this.bulkOps,
        {
          shop,
          maxConcurrent: this.config.maxConcurrent,
          maxFileSizeBytes: 100 * 1024 * 1024, // 100MB
          pollIntervalMs: 2000,
          bucketCount: this.config.bucketCount,
        },
        this.config.debug
      );

      // Step 3: Chunk the workload
      const chunks = queueManager.chunkWorkload(jsonlLines);

      if (this.config.debug) {
        console.log(`Split into ${chunks.length} chunks for concurrent processing`);
        chunks.forEach((chunk, i) => {
          console.log(`  Chunk ${i + 1}: ${chunk.jsonlLines.length} lines (~${Math.round(chunk.estimatedSizeBytes / 1024)}KB)`);
        });
      }

      // Step 4: Process all chunks concurrently
      await queueManager.processChunks(
        chunks,
        PRODUCT_UPDATE_MUTATION,
        (totalCompleted) => {
          // Track progress across all chunks
          if (onProgress) {
            onProgress({
              status: "RUNNING",
              productsUpdated: totalCompleted,
              timestamp: Date.now(),
            });
          }
        }
      );

      // Step 5: Get summary and return results
      const summary = queueManager.getSummary();

      if (summary.failed > 0) {
        return {
          success: false,
          productsUpdated: summary.totalObjectsCreated,
          totalTime: Date.now() - startTime,
          chunksProcessed: summary.totalChunks,
          error: `${summary.failed} out of ${summary.totalChunks} chunks failed`,
        };
      }

      return {
        success: true,
        productsUpdated: summary.totalObjectsCreated,
        totalTime: Date.now() - startTime,
        chunksProcessed: summary.totalChunks,
      };
    } catch (error) {
      // Log error to console so it's visible even with spinner
      console.error("\n❌ Bulk operations error:", error);

      return {
        success: false,
        productsUpdated: 0,
        totalTime: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Generate JSONL lines for product updates
   *
   * This creates the JSONL format required by bulkOperationRunMutation.
   * Each line is a JSON object with the mutation input.
   *
   * When products include existing tags, the new tags are merged with existing ones
   * to preserve all tags (e.g., benchmark tags, etc.)
   *
   * @param products - Product GIDs or products with existing tags
   * @param updates - Updates to apply
   * @returns Array of JSONL strings
   */
  private generateJSONLLines(
    products: string[] | ProductWithTags[],
    updates: ProductUpdates
  ): string[] {
    const lines: string[] = [];

    for (const product of products) {
      // Extract ID and existing tags
      const id = typeof product === "string" ? product : product.id;
      const existingTags = typeof product === "string" ? [] : product.tags;

      // Construct the input object for productUpdate mutation
      const input: Record<string, unknown> = { id };

      // Merge tags if provided
      if (updates.tags && updates.tags.length > 0) {
        // Combine existing tags with new tags, removing duplicates
        const mergedTags = Array.from(new Set([...existingTags, ...updates.tags]));
        input.tags = mergedTags;
      } else if (existingTags.length > 0) {
        // No new tags, but preserve existing tags
        input.tags = existingTags;
      }

      // Add metafields if provided
      if (updates.metafields && updates.metafields.length > 0) {
        input.metafields = updates.metafields;
      }

      // Convert to JSONL format (one JSON object per line)
      lines.push(JSON.stringify({ input }));
    }

    return lines;
  }

  /**
   * Get method name for display purposes
   */
  getMethodName(): string {
    return "Bulk Operations";
  }
}
