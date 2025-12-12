/**
 * Variant Bulk Operations Runner
 *
 * Handles bulk updates to product variants using productVariantsBulkUpdate.
 * Groups variants by product and applies price updates efficiently.
 */

import type { BulkOperationManager } from "../bulk-operations/index.js";
import type { VariantInfo } from "../utils/extract-variant-ids.js";

/**
 * Variant update configuration
 */
export interface VariantUpdates {
  priceAdjustment?: {
    type: "percentage" | "fixed";
    value: number; // e.g., 10 for 10% increase, or 5.00 for $5 increase
  };
  compareAtPrice?: string;
  inventoryQuantity?: number;
}

/**
 * Variant bulk operation configuration
 */
export interface VariantBulkRunnerConfig {
  maxConcurrent?: number;
  bucketCount?: number;
  debug?: boolean;
}

/**
 * Variant bulk operation result
 */
export interface VariantBulkResult {
  success: boolean;
  variantsUpdated: number;
  totalTime: number;
  error?: string;
}

/**
 * Progress callback
 */
export type VariantProgressCallback = (progress: {
  status: string;
  variantsUpdated: number;
  timestamp: number;
}) => void;

/**
 * Product variant bulk update mutation
 */
const VARIANT_BULK_UPDATE_MUTATION = `
mutation call($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants {
      id
      price
    }
    userErrors {
      field
      message
    }
  }
}
`;

/**
 * VariantBulkRunner - Handles bulk variant updates with price adjustments
 */
export class VariantBulkRunner {
  constructor(
    private readonly bulkOps: BulkOperationManager,
    private readonly config: VariantBulkRunnerConfig = {}
  ) {}

  /**
   * Update variants with price adjustments
   */
  async updateVariants(
    shop: string,
    variants: VariantInfo[],
    updates: VariantUpdates,
    onProgress?: VariantProgressCallback
  ): Promise<VariantBulkResult> {
    const startTime = Date.now();

    try {
      // Group variants by product
      const variantsByProduct = this.groupVariantsByProduct(variants);

      // Generate update data
      const updateData = this.generateUpdateData(variantsByProduct, updates);

      // Track progress
      let totalVariantsProcessed = 0;
      const totalVariants = variants.length;

      // Run bulk mutation
      const result = await this.bulkOps.runBulkMutation(
        shop,
        VARIANT_BULK_UPDATE_MUTATION,
        updateData,
        {
          pollInterval: 2000,
          onProgress: (operation) => {
            // Estimate variants processed based on operation progress
            // Each operation processes one product's variants
            const operationsProcessed = parseInt(operation.objectCount || "0", 10);

            // Calculate approximate variants processed
            totalVariantsProcessed = Math.min(
              operationsProcessed * (totalVariants / variantsByProduct.size),
              totalVariants
            );

            if (onProgress) {
              onProgress({
                status: operation.status,
                variantsUpdated: Math.floor(totalVariantsProcessed),
                timestamp: Date.now(),
              });
            }
          },
        }
      );

      const endTime = Date.now();

      if (!result.success) {
        return {
          success: false,
          variantsUpdated: 0,
          totalTime: endTime - startTime,
          error: result.error,
        };
      }

      return {
        success: true,
        variantsUpdated: totalVariants,
        totalTime: endTime - startTime,
      };
    } catch (error) {
      return {
        success: false,
        variantsUpdated: 0,
        totalTime: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Group variants by their parent product
   */
  private groupVariantsByProduct(variants: VariantInfo[]): Map<string, VariantInfo[]> {
    const grouped = new Map<string, VariantInfo[]>();

    for (const variant of variants) {
      const existing = grouped.get(variant.productId);
      if (existing) {
        existing.push(variant);
      } else {
        grouped.set(variant.productId, [variant]);
      }
    }

    return grouped;
  }

  /**
   * Generate update data for bulk mutation
   */
  private async* generateUpdateData(
    variantsByProduct: Map<string, VariantInfo[]>,
    updates: VariantUpdates
  ): AsyncIterable<{
    productId: string;
    variants: Array<{
      id: string;
      price?: string;
      compareAtPrice?: string;
    }>;
  }> {
    for (const [productId, variants] of variantsByProduct) {
      const variantUpdates = variants.map(variant => {
        const update: {
          id: string;
          price?: string;
          compareAtPrice?: string;
        } = {
          id: variant.variantId,
        };

        // Apply price adjustment
        if (updates.priceAdjustment) {
          const currentPrice = parseFloat(variant.price);
          let newPrice: number;

          if (updates.priceAdjustment.type === "percentage") {
            // Percentage adjustment (e.g., 10% increase)
            newPrice = currentPrice * (1 + updates.priceAdjustment.value / 100);
          } else {
            // Fixed adjustment (e.g., $5 increase)
            newPrice = currentPrice + updates.priceAdjustment.value;
          }

          update.price = Math.max(0, newPrice).toFixed(2);
        }

        // Apply compare at price if specified
        if (updates.compareAtPrice) {
          update.compareAtPrice = updates.compareAtPrice;
        }

        return update;
      });

      yield {
        productId,
        variants: variantUpdates,
      };
    }
  }
}
