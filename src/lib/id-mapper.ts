/**
 * ID translation layer for mapping source shop IDs to destination shop IDs
 */

import type { IdMapping } from "../types/index.js";
import { writeFile, readFile } from "node:fs/promises";

/**
 * Manages ID mappings between source and destination shops
 * Critical for maintaining referential integrity across shops
 */
export class IDMapper {
  private mappings: Map<string, string>; // sourceId → destinationId
  private reverseMap: Map<string, string>; // destinationId → sourceId
  private resourceTypeMap: Map<string, string>; // sourceId → resourceType

  constructor(initialMappings?: readonly IdMapping[]) {
    this.mappings = new Map();
    this.reverseMap = new Map();
    this.resourceTypeMap = new Map();

    if (initialMappings) {
      for (const mapping of initialMappings) {
        this.addMapping(mapping.sourceId, mapping.destinationId, mapping.resourceType);
      }
    }
  }

  /**
   * Add a new ID mapping
   */
  addMapping(sourceId: string, destinationId: string, resourceType: string): void {
    this.mappings.set(sourceId, destinationId);
    this.reverseMap.set(destinationId, sourceId);
    this.resourceTypeMap.set(sourceId, resourceType);
  }

  /**
   * Get destination ID for a source ID
   */
  getDestinationId(sourceId: string): string | undefined {
    return this.mappings.get(sourceId);
  }

  /**
   * Get source ID for a destination ID (reverse lookup)
   */
  getSourceId(destinationId: string): string | undefined {
    return this.reverseMap.get(destinationId);
  }

  /**
   * Check if a source ID has been mapped
   */
  hasMapped(sourceId: string): boolean {
    return this.mappings.has(sourceId);
  }

  /**
   * Get all mappings for a specific resource type
   */
  getMappingsForType(resourceType: string): readonly IdMapping[] {
    const result: IdMapping[] = [];

    for (const [sourceId, type] of this.resourceTypeMap.entries()) {
      if (type === resourceType) {
        const destinationId = this.mappings.get(sourceId);
        if (destinationId) {
          result.push({ sourceId, destinationId, resourceType });
        }
      }
    }

    return result;
  }

  /**
   * Get total count of mappings
   */
  get size(): number {
    return this.mappings.size;
  }

  /**
   * Recursively rewrite IDs in an object
   * Handles nested objects, arrays, and GraphQL GID formats
   */
  rewriteIds<T>(obj: T): T {
    if (obj === null || obj === undefined) {
      return obj;
    }

    // Handle arrays
    if (Array.isArray(obj)) {
      return obj.map((item) => this.rewriteIds(item)) as T;
    }

    // Handle objects
    if (typeof obj === "object") {
      const result: Record<string, unknown> = {};

      for (const [key, value] of Object.entries(obj)) {
        // Check if this is an ID field
        if (this.isIdField(key, value)) {
          const mapped = this.getDestinationId(value as string);
          result[key] = mapped ?? value;
        } else {
          result[key] = this.rewriteIds(value);
        }
      }

      return result as T;
    }

    return obj;
  }

  /**
   * Check if a field is likely an ID field
   */
  private isIdField(key: string, value: unknown): boolean {
    if (typeof value !== "string") {
      return false;
    }

    // Check if it's a GraphQL GID
    if (value.startsWith("gid://shopify/")) {
      return true;
    }

    // Check common ID field names
    const idFieldNames = [
      "id",
      "productId",
      "customerId",
      "variantId",
      "collectionId",
      "orderId",
      "discountId",
    ];

    return idFieldNames.includes(key);
  }

  /**
   * Extract resource type from GraphQL GID
   * e.g., "gid://shopify/Product/123" → "Product"
   */
  static extractResourceType(gid: string): string | null {
    const match = gid.match(/^gid:\/\/shopify\/([^/]+)\//);
    return match?.[1] ?? null;
  }

  /**
   * Extract numeric ID from GraphQL GID
   * e.g., "gid://shopify/Product/123" → "123"
   */
  static extractNumericId(gid: string): string | null {
    const match = gid.match(/^gid:\/\/shopify\/[^/]+\/(.+)$/);
    return match?.[1] ?? null;
  }

  /**
   * Save mappings to a file for resume capability
   */
  async saveTo(filepath: string): Promise<void> {
    const data: IdMapping[] = [];

    for (const [sourceId, destinationId] of this.mappings.entries()) {
      const resourceType = this.resourceTypeMap.get(sourceId) ?? "Unknown";
      data.push({ sourceId, destinationId, resourceType });
    }

    await writeFile(filepath, JSON.stringify(data, null, 2), "utf-8");
  }

  /**
   * Load mappings from a file
   */
  static async loadFrom(filepath: string): Promise<IDMapper> {
    try {
      const content = await readFile(filepath, "utf-8");
      const data = JSON.parse(content) as IdMapping[];
      return new IDMapper(data);
    } catch (error) {
      // File doesn't exist or is invalid, return empty mapper
      return new IDMapper();
    }
  }

  /**
   * Merge another mapper's mappings into this one
   */
  merge(other: IDMapper): void {
    for (const [sourceId, destinationId] of other.mappings.entries()) {
      const resourceType = other.resourceTypeMap.get(sourceId) ?? "Unknown";
      this.addMapping(sourceId, destinationId, resourceType);
    }
  }

  /**
   * Clear all mappings
   */
  clear(): void {
    this.mappings.clear();
    this.reverseMap.clear();
    this.resourceTypeMap.clear();
  }

  /**
   * Get statistics about mappings
   */
  getStats(): {
    readonly total: number;
    readonly byType: ReadonlyMap<string, number>;
  } {
    const byType = new Map<string, number>();

    for (const resourceType of this.resourceTypeMap.values()) {
      byType.set(resourceType, (byType.get(resourceType) ?? 0) + 1);
    }

    return {
      total: this.mappings.size,
      byType,
    };
  }
}
