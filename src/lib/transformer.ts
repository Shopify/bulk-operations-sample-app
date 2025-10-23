/**
 * Transformation pipeline for converting query responses to mutation inputs
 * Handles GraphQL edge/node structure, field mapping, and ID rewriting
 */

import type { ResourceType } from "../types/index.js";
import type { IDMapper } from "./id-mapper.js";
import type { SchemaIntrospector } from "./schema-introspector.js";

/**
 * Transform configuration for a specific resource type
 */
export interface TransformConfig {
  readonly resourceType: ResourceType;
  readonly stripFields: readonly string[]; // Fields to remove (read-only)
  readonly renameFields: ReadonlyMap<string, string>; // oldName → newName
  readonly flattenConnections: boolean; // Convert edges/node to flat arrays
  readonly customTransforms?: ReadonlyMap<string, (value: unknown) => unknown>;
}

/**
 * Transformer that converts bulk query results to bulk mutation inputs
 */
export class ResourceTransformer {
  constructor(
    private readonly idMapper: IDMapper,
    private readonly schemaIntrospector: SchemaIntrospector
  ) {}

  /**
   * Transform a query result to a mutation input
   */
  async transform(
    data: Record<string, unknown>,
    config: TransformConfig
  ): Promise<Record<string, unknown>> {
    let result = { ...data };

    // Step 1: Flatten GraphQL connections (edges/node structure)
    if (config.flattenConnections) {
      result = this.flattenConnections(result);
    }

    // Step 2: Strip read-only fields
    result = this.stripFields(result, config.stripFields);

    // Step 3: Rename fields
    result = this.renameFields(result, config.renameFields);

    // Step 4: Rewrite IDs
    result = this.idMapper.rewriteIds(result);

    // Step 5: Apply custom transforms
    if (config.customTransforms) {
      result = this.applyCustomTransforms(result, config.customTransforms);
    }

    // Step 6: Remove fields not in mutation input schema
    result = await this.stripNonWritableFields(result, config.resourceType);

    return result;
  }

  /**
   * Transform a stream of query results
   */
  async *transformStream(
    stream: AsyncIterable<Record<string, unknown>>,
    config: TransformConfig
  ): AsyncIterable<Record<string, unknown>> {
    for await (const item of stream) {
      // Only transform items of the target resource type
      if (item["__typename"] === this.getTypeName(config.resourceType)) {
        yield await this.transform(item, config);
      }
    }
  }

  /**
   * Flatten GraphQL connection structures
   * Converts: { edges: [{ node: { ... } }] } → [{ ... }]
   */
  private flattenConnections(obj: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      if (this.isConnection(value)) {
        // Flatten connection
        const edges = (value as { edges?: Array<{ node: unknown }> }).edges ?? [];
        result[key] = edges.map((edge) => {
          const node = edge.node;
          return typeof node === "object" && node !== null
            ? this.flattenConnections(node as Record<string, unknown>)
            : node;
        });
      } else if (Array.isArray(value)) {
        // Recursively process arrays
        result[key] = value.map((item) =>
          typeof item === "object" && item !== null
            ? this.flattenConnections(item as Record<string, unknown>)
            : item
        );
      } else if (typeof value === "object" && value !== null) {
        // Recursively process nested objects
        result[key] = this.flattenConnections(value as Record<string, unknown>);
      } else {
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Check if a value is a GraphQL connection object
   */
  private isConnection(value: unknown): boolean {
    if (typeof value !== "object" || value === null) {
      return false;
    }

    const obj = value as Record<string, unknown>;
    return "edges" in obj && Array.isArray(obj["edges"]);
  }

  /**
   * Strip specified fields from an object
   */
  private stripFields(
    obj: Record<string, unknown>,
    fieldsToStrip: readonly string[]
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      if (fieldsToStrip.includes(key)) {
        continue; // Skip this field
      }

      if (Array.isArray(value)) {
        result[key] = value.map((item) =>
          typeof item === "object" && item !== null
            ? this.stripFields(item as Record<string, unknown>, fieldsToStrip)
            : item
        );
      } else if (typeof value === "object" && value !== null) {
        result[key] = this.stripFields(value as Record<string, unknown>, fieldsToStrip);
      } else {
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Rename fields according to mapping
   */
  private renameFields(
    obj: Record<string, unknown>,
    renameMap: ReadonlyMap<string, string>
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      const newKey = renameMap.get(key) ?? key;

      if (Array.isArray(value)) {
        result[newKey] = value.map((item) =>
          typeof item === "object" && item !== null
            ? this.renameFields(item as Record<string, unknown>, renameMap)
            : item
        );
      } else if (typeof value === "object" && value !== null) {
        result[newKey] = this.renameFields(value as Record<string, unknown>, renameMap);
      } else {
        result[newKey] = value;
      }
    }

    return result;
  }

  /**
   * Apply custom transformation functions
   */
  private applyCustomTransforms(
    obj: Record<string, unknown>,
    transforms: ReadonlyMap<string, (value: unknown) => unknown>
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      const transform = transforms.get(key);

      if (transform) {
        result[key] = transform(value);
      } else if (Array.isArray(value)) {
        result[key] = value.map((item) =>
          typeof item === "object" && item !== null
            ? this.applyCustomTransforms(item as Record<string, unknown>, transforms)
            : item
        );
      } else if (typeof value === "object" && value !== null) {
        result[key] = this.applyCustomTransforms(value as Record<string, unknown>, transforms);
      } else {
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Remove fields that are not writable (not in mutation input schema)
   */
  private async stripNonWritableFields(
    obj: Record<string, unknown>,
    resourceType: ResourceType
  ): Promise<Record<string, unknown>> {
    const writableFields = await this.schemaIntrospector.getMutationInputFields(resourceType);
    const writableSet = new Set(writableFields);

    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      if (writableSet.has(key) || key === "__typename") {
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Get GraphQL type name for a resource type
   */
  private getTypeName(resourceType: ResourceType): string {
    const mapping: Record<ResourceType, string> = {
      products: "Product",
      customers: "Customer",
      orders: "Order",
      discounts: "DiscountNode",
      content: "Page",
    };

    return mapping[resourceType];
  }

  /**
   * Create default transform config for a resource type
   */
  static createDefaultConfig(resourceType: ResourceType): TransformConfig {
    // Common read-only fields across all resources
    const commonReadOnlyFields = [
      "id", // Will be rewritten by ID mapper
      "createdAt",
      "updatedAt",
      "legacyResourceId",
      "__typename",
    ];

    switch (resourceType) {
      case "products":
        return {
          resourceType: "products",
          stripFields: [
            ...commonReadOnlyFields,
            "publishedAt",
            "onlineStoreUrl",
            "onlineStorePreviewUrl",
            "priceRangeV2",
            "compareAtPriceRange",
          ],
          renameFields: new Map(),
          flattenConnections: true,
        };

      case "customers":
        return {
          resourceType: "customers",
          stripFields: [
            ...commonReadOnlyFields,
            "numberOfOrders",
            "amountSpent",
            "lifetimeDuration",
            "ordersCount",
          ],
          renameFields: new Map(),
          flattenConnections: true,
        };

      case "orders":
        return {
          resourceType: "orders",
          stripFields: [
            ...commonReadOnlyFields,
            "name", // Order name is auto-generated
            "displayFinancialStatus",
            "displayFulfillmentStatus",
            "totalPrice",
            "subtotalPrice",
          ],
          renameFields: new Map([["customer", "customerId"]]),
          flattenConnections: true,
        };

      case "discounts":
        return {
          resourceType: "discounts",
          stripFields: [...commonReadOnlyFields, "asyncUsageCount", "codeCount"],
          renameFields: new Map(),
          flattenConnections: true,
        };

      case "content":
        return {
          resourceType: "content",
          stripFields: [...commonReadOnlyFields, "onlineStoreUrl"],
          renameFields: new Map(),
          flattenConnections: true,
        };

      default:
        throw new Error(`Unknown resource type: ${resourceType}`);
    }
  }
}
