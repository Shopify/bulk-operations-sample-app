/**
 * Products resource handler with full relationship support
 * Handles: products, variants, images, metafields, collections, inventory
 */

import type { BulkOperationManager } from "../lib/bulk-operations.js";
import type { IDMapper } from "../lib/id-mapper.js";
import type { ResourceTransformer, TransformConfig } from "../lib/transformer.js";

/**
 * Products export query with all relationships
 * Includes: basic product fields, variants, images, metafields, collections
 */
export const PRODUCTS_EXPORT_QUERY = `
{
  products {
    edges {
      node {
        __typename
        id
        title
        descriptionHtml
        handle
        productType
        vendor
        tags
        status
        seo {
          title
          description
        }
        variants {
          edges {
            node {
              __typename
              id
              title
              sku
              price
              compareAtPrice
              barcode
              inventoryPolicy
              taxable
              inventoryItem {
                id
              }
              inventoryQuantity
              selectedOptions {
                name
                value
              }
            }
          }
        }
        images {
          edges {
            node {
              __typename
              id
              url
              altText
            }
          }
        }
        metafields {
          edges {
            node {
              __typename
              id
              namespace
              key
              value
              type
            }
          }
        }
        collections {
          edges {
            node {
              __typename
              id
              title
              handle
            }
          }
        }
      }
    }
  }
}
`;

/**
 * Products import mutation
 */
export const PRODUCTS_IMPORT_MUTATION = `
mutation call($input: ProductInput!) {
  productCreate(input: $input) {
    product {
      id
      title
      handle
    }
    userErrors {
      field
      message
    }
  }
}
`;

/**
 * Products resource handler
 */
export class ProductsResourceHandler {
  constructor(
    private readonly bulkOps: BulkOperationManager,
    private readonly idMapper: IDMapper,
    private readonly transformer: ResourceTransformer
  ) {}

  /**
   * Export products from source shop
   */
  async export(
    shop: string,
    options?: { useCache?: boolean; forceExport?: boolean }
  ): Promise<AsyncIterable<Record<string, unknown>>> {
    const result = await this.bulkOps.runBulkQuery(shop, PRODUCTS_EXPORT_QUERY, {
      resourceType: "products",
      ...(options?.useCache !== undefined && { useCache: options.useCache }),
      ...(options?.forceExport !== undefined && { forceExport: options.forceExport }),
      onProgress: (op) => {
        const objectCount = op.objectCount ?? 0;
        const status = op.status;
        console.log(`📊 Export ${status}: ${objectCount} objects processed`);
      },
    });

    if (!result.success) {
      throw new Error(`Product export failed: ${result.error}`);
    }

    return result.data;
  }

  /**
   * Transform exported products for import
   */
  async *transform(
    exportedData: AsyncIterable<Record<string, unknown>>
  ): AsyncIterable<{ input: Record<string, unknown> }> {
    const config = this.createTransformConfig();

    for await (const item of exportedData) {
      // Only process Product objects (not variants, images, etc.)
      if (item["__typename"] !== "Product") {
        continue;
      }

      // Transform the product
      const transformed = await this.transformer.transform(item, config);

      // Prepare for mutation (wrap in input)
      yield { input: transformed };

      // Store ID mapping for future reference
      if (typeof item["id"] === "string" && typeof transformed["id"] === "string") {
        this.idMapper.addMapping(item["id"], transformed["id"], "Product");
      }
    }
  }

  /**
   * Import products to destination shop
   */
  async import(
    shop: string,
    transformedData: AsyncIterable<{ input: Record<string, unknown> }>
  ): Promise<void> {
    const result = await this.bulkOps.runBulkMutation(shop, PRODUCTS_IMPORT_MUTATION, transformedData, {
      onProgress: (op) => {
        const objectCount = op.objectCount ?? 0;
        const status = op.status;
        console.log(`📊 Import ${status}: ${objectCount} operations processed`);
      },
    });

    if (!result.success) {
      throw new Error(`Product import failed: ${result.error}`);
    }

    // Parse results to extract created product IDs
    if (result.url) {
      await this.extractCreatedIds(result.url);
    }
  }

  /**
   * Extract created product IDs from bulk mutation results
   */
  private async extractCreatedIds(resultsUrl: string): Promise<void> {
    const response = await fetch(resultsUrl);
    if (!response.ok || !response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;

        try {
          const result = JSON.parse(line) as {
            __typename?: string;
            id?: string;
            __parentId?: string;
          };

          // Extract product ID from result
          if (result.__typename === "Product" && result.id && result.__parentId) {
            // Map source ID (__parentId) to created ID
            this.idMapper.addMapping(result.__parentId, result.id, "Product");
          }
        } catch {
          // Ignore parse errors
        }
      }
    }
  }

  /**
   * Create transform configuration for products
   */
  private createTransformConfig(): TransformConfig {
    return {
      resourceType: "products",
      stripFields: [
        // Read-only fields
        "id",
        "createdAt",
        "updatedAt",
        "publishedAt",
        "legacyResourceId",
        "__typename",
        "onlineStoreUrl",
        "onlineStorePreviewUrl",
        "priceRangeV2",
        "compareAtPriceRange",
        // Variant read-only fields
        "inventoryQuantity", // Handled separately via inventory API
        "inventoryItem",
        "displayName",
      ],
      renameFields: new Map([
        // Collections need special handling (edges → collectionsToJoin)
        ["collections", "collectionsToJoin"],
      ]),
      flattenConnections: true,
      customTransforms: new Map([
        // Transform collections from full objects to just IDs
        [
          "collectionsToJoin",
          (value: unknown): unknown => {
            if (Array.isArray(value)) {
              return value
                .map((c) => (typeof c === "object" && c !== null ? (c as { id?: string }).id : null))
                .filter((id): id is string => id !== null);
            }
            return value;
          },
        ],
        // Transform images to URL-based format
        [
          "images",
          (value: unknown): unknown => {
            if (Array.isArray(value)) {
              return value.map((img) => {
                if (typeof img === "object" && img !== null) {
                  const { url, altText } = img as { url?: string; altText?: string };
                  return { src: url, altText };
                }
                return img;
              });
            }
            return value;
          },
        ],
      ]),
    };
  }

  /**
   * Full copy workflow (export → transform → import)
   */
  async copy(
    fromShop: string,
    toShop: string,
    options?: { useCache?: boolean; forceExport?: boolean }
  ): Promise<void> {
    console.log("Exporting products from source shop...");
    const exported = await this.export(fromShop, options);

    console.log("Transforming product data...");
    const transformed = this.transform(exported);

    console.log("Importing products to destination shop...");
    await this.import(toShop, transformed);

    console.log("Product copy completed successfully!");

    // Print mapping statistics
    const stats = this.idMapper.getStats();
    console.log(`Total products mapped: ${stats.byType.get("Product") ?? 0}`);
  }
}
