/**
 * Customers resource handler with basic field support
 * Handles: customers with basic contact information
 */

import type { BulkOperationManager } from "../lib/bulk-operations.js";
import type { IDMapper } from "../lib/id-mapper.js";
import type { ResourceTransformer, TransformConfig } from "../lib/transformer.js";

/**
 * Customers export query with basic fields
 */
export const CUSTOMERS_EXPORT_QUERY = `
{
  customers {
    edges {
      node {
        __typename
        id
        firstName
        lastName
        email
        phone
        note
        tags
        locale
        taxExempt
        createdAt
        updatedAt
        verifiedEmail
      }
    }
  }
}
`;

/**
 * Customers import mutation
 */
export const CUSTOMERS_IMPORT_MUTATION = `
mutation call($input: CustomerInput!) {
  customerCreate(input: $input) {
    customer {
      id
      email
      firstName
      lastName
    }
    userErrors {
      field
      message
    }
  }
}
`;

/**
 * Customers resource handler
 */
export class CustomersResourceHandler {
  constructor(
    private readonly bulkOps: BulkOperationManager,
    private readonly idMapper: IDMapper,
    private readonly transformer: ResourceTransformer
  ) {}

  /**
   * Export customers from source shop
   */
  async export(
    shop: string,
    options?: { useCache?: boolean; forceExport?: boolean }
  ): Promise<AsyncIterable<Record<string, unknown>>> {
    const result = await this.bulkOps.runBulkQuery(shop, CUSTOMERS_EXPORT_QUERY, {
      resourceType: "customers",
      ...(options?.useCache !== undefined && { useCache: options.useCache }),
      ...(options?.forceExport !== undefined && { forceExport: options.forceExport }),
      onProgress: (op) => {
        const objectCount = op.objectCount ?? 0;
        const status = op.status;
        console.log(`📊 Export ${status}: ${objectCount} objects processed`);
      },
    });

    if (!result.success) {
      throw new Error(`Customer export failed: ${result.error}`);
    }

    return result.data;
  }

  /**
   * Transform exported customers for import
   */
  async *transform(
    exportedData: AsyncIterable<Record<string, unknown>>
  ): AsyncIterable<{ input: Record<string, unknown> }> {
    const config = this.createTransformConfig();

    for await (const item of exportedData) {
      // Only process Customer objects
      if (item["__typename"] !== "Customer") {
        continue;
      }

      // Transform the customer
      const transformed = await this.transformer.transform(item, config);

      // Prepare for mutation (wrap in input)
      yield { input: transformed };

      // Store ID mapping for future reference
      if (typeof item["id"] === "string" && typeof transformed["id"] === "string") {
        this.idMapper.addMapping(item["id"], transformed["id"], "Customer");
      }
    }
  }

  /**
   * Import customers to destination shop
   */
  async import(
    shop: string,
    transformedData: AsyncIterable<{ input: Record<string, unknown> }>
  ): Promise<void> {
    const result = await this.bulkOps.runBulkMutation(shop, CUSTOMERS_IMPORT_MUTATION, transformedData, {
      onProgress: (op) => {
        const objectCount = op.objectCount ?? 0;
        const status = op.status;
        console.log(`📊 Import ${status}: ${objectCount} operations processed`);
      },
    });

    if (!result.success) {
      throw new Error(`Customer import failed: ${result.error}`);
    }

    // Parse results to extract created customer IDs
    if (result.url) {
      await this.extractCreatedIds(result.url);
    }
  }

  /**
   * Extract created customer IDs from bulk mutation results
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

          // Extract customer ID from result
          if (result.__typename === "Customer" && result.id && result.__parentId) {
            // Map source ID (__parentId) to created ID
            this.idMapper.addMapping(result.__parentId, result.id, "Customer");
          }
        } catch {
          // Ignore parse errors
        }
      }
    }
  }

  /**
   * Create transform configuration for customers
   */
  private createTransformConfig(): TransformConfig {
    return {
      resourceType: "customers",
      stripFields: [
        // Read-only fields
        "id",
        "createdAt",
        "updatedAt",
        "legacyResourceId",
        "__typename",
        "verifiedEmail",
      ],
      renameFields: new Map(),
      flattenConnections: false,
      customTransforms: new Map(),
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
    console.log("Exporting customers from source shop...");
    const exported = await this.export(fromShop, options);

    console.log("Transforming customer data...");
    const transformed = this.transform(exported);

    console.log("Importing customers to destination shop...");
    await this.import(toShop, transformed);

    console.log("Customer copy completed successfully!");

    // Print mapping statistics
    const stats = this.idMapper.getStats();
    console.log(`Total customers mapped: ${stats.byType.get("Customer") ?? 0}`);
  }
}
