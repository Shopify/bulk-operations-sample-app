/**
 * Runtime dependency discovery and resolution for bulk operations
 * Analyzes query results for GraphQL GIDs and fetches missing dependencies
 */

import { IDMapper } from "./id-mapper.js";
import type { BulkOperationManager } from "./bulk-operations.js";
import type { ResourceType } from "../types/index.js";

/**
 * Extract all GraphQL GIDs from a data structure
 * Recursively walks objects/arrays to find all gid://shopify/* references
 */
export function extractAllGids(data: unknown): Set<string> {
  const gids = new Set<string>();

  function walk(obj: unknown): void {
    if (obj === null || obj === undefined) {
      return;
    }

    // Check if this is a GID string
    if (typeof obj === "string" && obj.startsWith("gid://shopify/")) {
      gids.add(obj);
      return;
    }

    // Recursively walk arrays
    if (Array.isArray(obj)) {
      for (const item of obj) {
        walk(item);
      }
      return;
    }

    // Recursively walk objects
    if (typeof obj === "object") {
      for (const value of Object.values(obj)) {
        walk(value);
      }
    }
  }

  // Handle both single items and arrays
  if (Array.isArray(data)) {
    for (const item of data) {
      walk(item);
    }
  } else {
    walk(data);
  }

  return gids;
}

/**
 * Group GIDs by resource type and filter out already-mapped IDs
 * Returns a map of resource type to array of unmapped GIDs
 */
export function groupAndFilterUnmapped(
  gids: Set<string> | ReadonlySet<string>,
  idMapper: IDMapper
): ReadonlyMap<string, readonly string[]> {
  const groups = new Map<string, string[]>();

  for (const gid of gids) {
    // Skip if already mapped
    if (idMapper.hasMapped(gid)) {
      continue;
    }

    // Extract resource type from GID
    const resourceType = IDMapper.extractResourceType(gid);
    if (!resourceType) {
      continue;
    }

    // Group by resource type
    if (!groups.has(resourceType)) {
      groups.set(resourceType, []);
    }
    groups.get(resourceType)!.push(gid);
  }

  return groups;
}

/**
 * Fetch specific resources by ID using regular API (not bulk operations)
 * Uses nodes(ids: [...]) query which supports up to 250 IDs per call
 *
 * Note: This is the ONLY way to fetch specific IDs - bulk operations cannot filter by ID
 *
 * @param shop - Shop domain
 * @param resourceType - Resource type (ProductVariant, Product, Customer, etc.)
 * @param gids - Set of GraphQL GIDs to fetch (max 250 per call)
 * @param bulkOps - Bulk operations manager (for GraphQL client access)
 * @param idMapper - ID mapper for tracking
 */
async function fetchSpecificIds(
  shop: string,
  resourceType: string,
  gids: ReadonlySet<string>,
  bulkOps: BulkOperationManager,
  idMapper: IDMapper
): Promise<void> {
  if (gids.size === 0) {
    return;
  }

  // Build nodes() query for targeted fetching
  const idsArray = Array.from(gids).map((id) => `"${id}"`).join(", ");

  // Map resource types to their GraphQL fields
  const resourceFields: Record<string, string> = {
    ProductVariant: `
      ... on ProductVariant {
        id
        title
        sku
        price
        inventoryQuantity
        product {
          id
        }
      }
    `,
    Product: `
      ... on Product {
        id
        title
        handle
        vendor
        productType
      }
    `,
    Customer: `
      ... on Customer {
        id
        email
        firstName
        lastName
      }
    `,
    Collection: `
      ... on Collection {
        id
        title
        handle
      }
    `,
  };

  const fields = resourceFields[resourceType] || `
    ... on ${resourceType} {
      id
    }
  `;

  const query = `
    {
      nodes(ids: [${idsArray}]) {
        ${fields}
      }
    }
  `;

  // Use regular GraphQL API (NOT bulk operation)
  const client = await bulkOps.getGraphQLClient(shop);
  const result = await client.query<{ nodes: Array<Record<string, unknown>> }>(query);

  // Populate ID mapper with fetched nodes
  if (result?.nodes) {
    for (const node of result.nodes) {
      if (node["id"] && typeof node["id"] === "string") {
        const type = IDMapper.extractResourceType(node["id"]);
        if (type) {
          // Self-mapping for dependency tracking during export phase
          idMapper.addMapping(node["id"], node["id"], type);
        }
      }
    }
  }
}

/**
 * Adaptive fetch strategy for dependencies using regular GraphQL API
 *
 * Note: Bulk operations CANNOT be used for fetching specific IDs because:
 * - Bulk queries require connection-based queries (edges/nodes pattern)
 * - The nodes(ids: [...]) query has no connections
 * - Bulk operations are designed to fetch ALL resources, not specific IDs
 *
 * Strategy:
 * - 0 dependencies: Skip
 * - 1-250 dependencies: Single regular API call with nodes(ids: [...])
 * - 251+ dependencies: Batch into groups of 250 (GraphQL limit)
 *
 * @param shop - Shop domain
 * @param dependenciesByType - Map of resource type to array of GIDs
 * @param bulkOps - Bulk operations manager (for GraphQL client access)
 * @param idMapper - ID mapper for tracking
 */
async function fetchDependenciesAdaptively(
  shop: string,
  dependenciesByType: ReadonlyMap<string, readonly string[]>,
  bulkOps: BulkOperationManager,
  idMapper: IDMapper
): Promise<void> {
  for (const [resourceType, gids] of dependenciesByType.entries()) {
    if (gids.length === 0) {
      // No dependencies of this type
      continue;
    }

    // Always use regular API for dependency fetching
    // Batch into groups of 250 for large sets
    console.log(`  Fetching ${gids.length} ${resourceType} via regular API...`);

    const batchSize = 250;
    if (gids.length <= batchSize) {
      // Single batch
      await fetchSpecificIds(shop, resourceType, new Set(gids), bulkOps, idMapper);
    } else {
      // Multiple batches
      console.log(`    Batching into ${Math.ceil(gids.length / batchSize)} groups of ${batchSize}...`);
      for (let i = 0; i < gids.length; i += batchSize) {
        const batch = gids.slice(i, i + batchSize);
        await fetchSpecificIds(shop, resourceType, new Set(batch), bulkOps, idMapper);
      }
    }
  }
}

/**
 * Fetch a resource with automatic dependency resolution
 *
 * This implements the export-first strategy for discovering dependencies:
 * 1. Export primary resource using bulk operation (e.g., orders)
 * 2. Buffer results in memory for dependency analysis
 * 3. Extract all GraphQL GIDs from buffered results
 * 4. Group GIDs by resource type, filter out already-mapped IDs
 * 5. Fetch dependencies serially using regular API:
 *    - Batch into groups of 250 IDs (GraphQL limit for nodes() query)
 *    - Use nodes(ids: [...]) query for each batch
 * 6. Yield buffered results (dependencies now tracked in IDMapper)
 *
 * Note: Dependencies are ALWAYS fetched via regular API (not bulk operations)
 * because bulk operations cannot filter by specific IDs.
 *
 * @param shop - Shop domain
 * @param primaryQuery - GraphQL bulk query for the primary resource
 * @param bulkOps - Bulk operations manager
 * @param idMapper - ID mapper for tracking dependencies
 * @param options - Cache options
 * @returns Async iterable of results
 */
export async function* fetchResourceWithDependencies<T extends Record<string, unknown>>(
  shop: string,
  primaryQuery: string,
  bulkOps: BulkOperationManager,
  idMapper: IDMapper,
  options?: { useCache?: boolean; forceExport?: boolean; resourceType?: ResourceType }
): AsyncIterable<T> {
  // 1. Query primary resource
  const result = await bulkOps.runBulkQuery(shop, primaryQuery, options);

  if (!result.success) {
    throw new Error(`Query failed: ${result.error}`);
  }

  const results = result.data;

  // 2. Buffer results for dependency analysis
  // Trade-off: Uses memory to enable dependency discovery
  const buffered: T[] = [];
  for await (const item of results) {
    buffered.push(item as T);
  }

  // 3. Extract all GraphQL GIDs from buffered results
  const gids = extractAllGids(buffered);

  // 4. Group by resource type, filter already-mapped
  const dependenciesByType = groupAndFilterUnmapped(gids, idMapper);

  // 5. Fetch dependencies adaptively (regular API for small sets, bulk for large)
  // We don't know what's needed until we analyze, so serial execution required
  await fetchDependenciesAdaptively(shop, dependenciesByType, bulkOps, idMapper);

  // 6. Yield buffered results (dependencies now tracked in IDMapper)
  for (const item of buffered) {
    yield item;
  }
}

/**
 * Statistics about discovered dependencies
 */
export interface DependencyStats {
  readonly totalGids: number;
  readonly byType: ReadonlyMap<string, number>;
  readonly unmappedCount: number;
}

/**
 * Get statistics about dependencies found in data
 */
export function analyzeDependencies(
  data: unknown,
  idMapper: IDMapper
): DependencyStats {
  const gids = extractAllGids(data);
  const grouped = groupAndFilterUnmapped(gids, idMapper);

  const byType = new Map<string, number>();
  let unmappedCount = 0;

  for (const [type, unmappedGids] of grouped.entries()) {
    byType.set(type, unmappedGids.length);
    unmappedCount += unmappedGids.length;
  }

  return {
    totalGids: gids.size,
    byType,
    unmappedCount,
  };
}
