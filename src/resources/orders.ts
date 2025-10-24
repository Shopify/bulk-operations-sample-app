/**
 * Orders and DraftOrders resource handler with dependency resolution
 * First resource to implement runtime dependency discovery pattern
 */

import type { BulkOperationManager } from "../lib/bulk-operations.js";
import type { IDMapper } from "../lib/id-mapper.js";
import { fetchResourceWithDependencies } from "../lib/dependency-resolver.js";

/**
 * GraphQL query for exporting orders with their line items and variants
 * Includes all necessary fields for reference and dependency tracking
 */
const ORDERS_EXPORT_QUERY = `
{
  orders {
    edges {
      node {
        id
        name
        email
        createdAt
        updatedAt
        cancelledAt
        closedAt
        processedAt
        confirmed
        displayFinancialStatus
        displayFulfillmentStatus
        subtotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalShippingPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalTaxSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        customer {
          id
          email
        }
        lineItems {
          edges {
            node {
              id
              name
              quantity
              variant {
                id
                title
                sku
              }
              product {
                id
                title
              }
            }
          }
        }
        shippingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
        billingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
      }
    }
  }
}
`;

/**
 * GraphQL query for exporting draft orders with their line items and variants
 * Draft orders have a slightly different structure than completed orders
 */
const DRAFT_ORDERS_EXPORT_QUERY = `
{
  draftOrders {
    edges {
      node {
        id
        name
        email
        createdAt
        updatedAt
        invoiceSentAt
        completedAt
        status
        subtotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalShippingPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalTaxSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        customer {
          id
          email
        }
        lineItems {
          edges {
            node {
              id
              name
              quantity
              variant {
                id
                title
                sku
              }
              product {
                id
                title
              }
            }
          }
        }
        shippingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
        billingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
      }
    }
  }
}
`;

/**
 * Combined query for both orders and draft orders
 * This allows us to export both types in a single bulk operation
 */
const COMBINED_ORDERS_QUERY = `
{
  orders {
    edges {
      node {
        id
        name
        email
        createdAt
        updatedAt
        cancelledAt
        closedAt
        processedAt
        confirmed
        displayFinancialStatus
        displayFulfillmentStatus
        subtotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalShippingPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalTaxSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        customer {
          id
          email
        }
        lineItems {
          edges {
            node {
              id
              name
              quantity
              variant {
                id
                title
                sku
              }
              product {
                id
                title
              }
            }
          }
        }
        shippingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
        billingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
      }
    }
  }
  draftOrders {
    edges {
      node {
        id
        name
        email
        createdAt
        updatedAt
        invoiceSentAt
        completedAt
        status
        subtotalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalShippingPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        totalTaxSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        customer {
          id
          email
        }
        lineItems {
          edges {
            node {
              id
              name
              quantity
              variant {
                id
                title
                sku
              }
              product {
                id
                title
              }
            }
          }
        }
        shippingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
        billingAddress {
          address1
          address2
          city
          province
          country
          zip
          firstName
          lastName
          phone
        }
      }
    }
  }
}
`;

/**
 * Draft order import mutation
 * Note: Requires write_draft_orders scope
 */
const DRAFT_ORDER_IMPORT_MUTATION = `
mutation call($input: DraftOrderInput!) {
  draftOrderCreate(input: $input) {
    draftOrder {
      id
      name
    }
    userErrors {
      field
      message
    }
  }
}
`;

/**
 * Orders and DraftOrders resource handler
 * Implements runtime dependency discovery for related resources
 *
 * Note: Orders are read-only in Shopify (created via checkout/API)
 * This handler provides export-only functionality for reference tracking
 */
export class OrdersResourceHandler {
  constructor(
    private readonly bulkOps: BulkOperationManager,
    private readonly idMapper: IDMapper
  ) {}

  /**
   * Export orders with automatic dependency resolution
   *
   * Uses runtime dependency discovery to automatically fetch:
   * - ProductVariants referenced in line items
   * - Products referenced in line items
   * - Customers associated with orders
   *
   * @param shop - Source shop domain
   * @param options - Cache options for bulk operations
   * @returns Async iterable of Order and DraftOrder objects
   */
  async export(
    shop: string,
    options?: { useCache?: boolean; forceExport?: boolean }
  ): Promise<AsyncIterable<Record<string, unknown>>> {
    console.log("📦 Exporting orders (export-first strategy)...");
    console.log("   Step 1: Export orders and draft orders via bulk operation");
    console.log("   Step 2: Analyze results to discover dependencies");
    console.log("   Step 3: Fetch dependencies via regular API (batched for large sets)");

    // Use fetchResourceWithDependencies for automatic dependency tracking
    // This implements export-first strategy:
    // 1. Export orders/draft orders FIRST using bulk operation
    // 2. Analyze results to extract unique GIDs
    // 3. Fetch dependencies via regular API:
    //    - Batch into groups of 250 IDs (GraphQL limit)
    //    - Use nodes(ids: [...]) query for each batch
    // 4. Return results with all dependencies tracked in IDMapper
    return fetchResourceWithDependencies(
      shop,
      COMBINED_ORDERS_QUERY,
      this.bulkOps,
      this.idMapper,
      { ...options, resourceType: "orders" }
    );
  }

  /**
   * Export only completed orders (not draft orders)
   *
   * @param shop - Source shop domain
   * @param options - Cache options
   * @returns Async iterable of Order objects
   */
  async exportOrders(
    shop: string,
    options?: { useCache?: boolean; forceExport?: boolean }
  ): Promise<AsyncIterable<Record<string, unknown>>> {
    console.log("📦 Exporting orders with dependency resolution...");

    return fetchResourceWithDependencies(
      shop,
      ORDERS_EXPORT_QUERY,
      this.bulkOps,
      this.idMapper,
      options
    );
  }

  /**
   * Export only draft orders (not completed orders)
   *
   * @param shop - Source shop domain
   * @param options - Cache options
   * @returns Async iterable of DraftOrder objects
   */
  async exportDraftOrders(
    shop: string,
    options?: { useCache?: boolean; forceExport?: boolean }
  ): Promise<AsyncIterable<Record<string, unknown>>> {
    console.log("📦 Exporting draft orders with dependency resolution...");

    return fetchResourceWithDependencies(
      shop,
      DRAFT_ORDERS_EXPORT_QUERY,
      this.bulkOps,
      this.idMapper,
      options
    );
  }

  /**
   * Count orders and draft orders in export
   *
   * @param exported - Async iterable from export()
   * @returns Object with counts by type
   */
  async count(
    exported: AsyncIterable<Record<string, unknown>>
  ): Promise<{ orders: number; draftOrders: number; total: number }> {
    let orderCount = 0;
    let draftOrderCount = 0;

    for await (const item of exported) {
      if (item["__typename"] === "Order") {
        orderCount++;
      } else if (item["__typename"] === "DraftOrder") {
        draftOrderCount++;
      }
    }

    return {
      orders: orderCount,
      draftOrders: draftOrderCount,
      total: orderCount + draftOrderCount,
    };
  }

  /**
   * Group line items by their parent order ID
   * In bulk exports, LineItems are separate objects with __parentId
   */
  private groupLineItemsByParent(
    allObjects: Record<string, unknown>[]
  ): Map<string, Record<string, unknown>[]> {
    const lineItemsByParent = new Map<string, Record<string, unknown>[]>();

    for (const obj of allObjects) {
      const id = obj["id"] as string;
      const parentId = obj["__parentId"] as string | undefined;

      // LineItems and DraftOrderLineItems have __parentId
      if (parentId && (id.includes("/LineItem/") || id.includes("/DraftOrderLineItem/"))) {
        const existing = lineItemsByParent.get(parentId) || [];
        existing.push(obj);
        lineItemsByParent.set(parentId, existing);
      }
    }

    return lineItemsByParent;
  }

  /**
   * Transform order/draft order to draft order input format
   * Combines Order + its LineItems (from separate bulk export objects)
   */
  private transformToDraftOrderInput(
    order: Record<string, unknown>,
    lineItems: Record<string, unknown>[]
  ): Record<string, unknown> | null {
    // Build line items array with variant ID rewriting
    const draftLineItems = [];
    for (const lineItem of lineItems) {
      const quantity = (lineItem["quantity"] as number) || 1;

      // Extract variant ID from line item
      // DraftOrderLineItems have nested variant objects
      // Regular LineItems may have variant as null (dependency resolution issue)
      let variantId: string | null = null;

      if (lineItem["variant"] && typeof lineItem["variant"] === "object") {
        const variant = lineItem["variant"] as Record<string, unknown>;
        variantId = variant["id"] as string;
      }

      // Skip line items without variant IDs
      if (!variantId) {
        console.log(`  Skipping line item without variant: ${lineItem["id"]}`);
        continue;
      }

      // Rewrite variant ID to destination shop
      const destVariantId = this.idMapper.getDestinationId(variantId);
      if (!destVariantId) {
        console.log(`  Warning: No mapping for variant ${variantId}, using source ID`);
      }

      draftLineItems.push({
        variantId: destVariantId || variantId,
        quantity,
      });
    }

    // Skip orders with no valid line items
    if (draftLineItems.length === 0) {
      return null;
    }

    // Build draft order input
    const input: Record<string, unknown> = {
      email: order["email"] || undefined,
      note: `Migrated order ${order["name"] || ""}`,
      lineItems: draftLineItems,
    };

    // Add customer if exists
    const customerId = order["customer"] as string | undefined;
    if (customerId) {
      const destCustomerId = this.idMapper.getDestinationId(customerId);
      if (destCustomerId) {
        input["customerId"] = destCustomerId;
      }
    }

    // Add shipping address if present
    if (order["shippingAddress"]) {
      const addr = order["shippingAddress"] as Record<string, unknown>;
      input["shippingAddress"] = {
        address1: addr["address1"],
        address2: addr["address2"],
        city: addr["city"],
        province: addr["province"],
        country: addr["country"],
        zip: addr["zip"],
        firstName: addr["firstName"],
        lastName: addr["lastName"],
        phone: addr["phone"],
      };
    }

    // Add billing address if present
    if (order["billingAddress"]) {
      const addr = order["billingAddress"] as Record<string, unknown>;
      input["billingAddress"] = {
        address1: addr["address1"],
        address2: addr["address2"],
        city: addr["city"],
        province: addr["province"],
        country: addr["country"],
        zip: addr["zip"],
        firstName: addr["firstName"],
        lastName: addr["lastName"],
        phone: addr["phone"],
      };
    }

    return input;
  }

  /**
   * Extract unique product IDs from line items
   * Returns Set of product GIDs that need to be fetched/imported
   */
  private extractProductDependencies(allObjects: Record<string, unknown>[]): {
    productIds: Set<string>;
    variantIds: Set<string>;
  } {
    const productIds = new Set<string>();
    const variantIds = new Set<string>();

    for (const obj of allObjects) {
      const id = obj["id"] as string;

      // Look at line items
      if (id.includes("/LineItem/") || id.includes("/DraftOrderLineItem/")) {
        // Extract variant ID
        if (obj["variant"] && typeof obj["variant"] === "object") {
          const variant = obj["variant"] as Record<string, unknown>;
          const variantId = variant["id"] as string;
          if (variantId) {
            variantIds.add(variantId);
          }
        }

        // Extract product ID
        if (obj["product"] && typeof obj["product"] === "object") {
          const product = obj["product"] as Record<string, unknown>;
          const productId = product["id"] as string;
          if (productId) {
            productIds.add(productId);
          }
        }
      }
    }

    return { productIds, variantIds };
  }

  /**
   * Fetch variant mappings for already-imported products
   * Queries both source and destination shops to match variants by position
   */
  private async fetchVariantMappingsFromDestination(
    sourceShop: string,
    destShop: string,
    sourceProductIds: string[]
  ): Promise<void> {
    // Get destination product IDs from mapper
    const destProductIds = sourceProductIds
      .map(sourceId => this.idMapper.getDestinationId(sourceId))
      .filter((id): id is string => id !== null);

    if (destProductIds.length === 0) {
      return;
    }

    // Query source shop for products and their variants
    const sourceIdsArray = sourceProductIds.map(id => `"${id}"`).join(", ");
    const sourceQuery = `
      {
        nodes(ids: [${sourceIdsArray}]) {
          ... on Product {
            id
            variants(first: 250) {
              edges {
                node {
                  id
                }
              }
            }
          }
        }
      }
    `;

    const sourceClient = await this.bulkOps.getGraphQLClient(sourceShop);
    const sourceResponse = await sourceClient.query<{ nodes?: unknown[] }>(sourceQuery);
    const sourceProducts = (sourceResponse.nodes || []) as Array<Record<string, unknown>>;

    // Build a map of source product ID → variant IDs
    const sourceVariantsByProduct = new Map<string, string[]>();
    for (const product of sourceProducts) {
      if (!product || typeof product !== "object") continue;

      const productId = product["id"] as string;
      if (!productId) continue;

      const variants = product["variants"] as Record<string, unknown>;
      if (!variants) continue;

      const edges = variants["edges"] as Array<Record<string, unknown>>;
      if (!edges) continue;

      const variantIds = edges.map(edge => {
        const node = edge["node"] as Record<string, unknown>;
        return node["id"] as string;
      }).filter(Boolean);
      sourceVariantsByProduct.set(productId, variantIds);
    }

    // Query destination shop for products and their variants
    const destIdsArray = destProductIds.map(id => `"${id}"`).join(", ");
    const destQuery = `
      {
        nodes(ids: [${destIdsArray}]) {
          ... on Product {
            id
            variants(first: 250) {
              edges {
                node {
                  id
                }
              }
            }
          }
        }
      }
    `;

    const destClient = await this.bulkOps.getGraphQLClient(destShop);
    const destResponse = await destClient.query<{ nodes?: unknown[] }>(destQuery);
    const destProducts = (destResponse.nodes || []) as Array<Record<string, unknown>>;

    // Build a map of destination product ID → variant IDs
    const destVariantsByProduct = new Map<string, string[]>();
    for (const product of destProducts) {
      if (!product || typeof product !== "object") continue;

      const productId = product["id"] as string;
      if (!productId) continue;

      const variants = product["variants"] as Record<string, unknown>;
      if (!variants) continue;

      const edges = variants["edges"] as Array<Record<string, unknown>>;
      if (!edges) continue;

      const variantIds = edges.map(edge => {
        const node = edge["node"] as Record<string, unknown>;
        return node["id"] as string;
      }).filter(Boolean);
      destVariantsByProduct.set(productId, variantIds);
    }

    // Match variants by position and create mappings
    let mappedCount = 0;
    for (let i = 0; i < sourceProductIds.length; i++) {
      const sourceProductId = sourceProductIds[i];
      const destProductId = destProductIds[i];

      if (!sourceProductId || !destProductId) continue;

      const sourceVariants = sourceVariantsByProduct.get(sourceProductId) || [];
      const destVariants = destVariantsByProduct.get(destProductId) || [];

      // Map variants by position (variants maintain order during import)
      for (let j = 0; j < Math.min(sourceVariants.length, destVariants.length); j++) {
        const sourceVariantId = sourceVariants[j];
        const destVariantId = destVariants[j];
        if (sourceVariantId && destVariantId) {
          this.idMapper.addMapping(sourceVariantId, destVariantId, "ProductVariant");
          mappedCount++;
        }
      }
    }

    console.log(`    Mapped ${mappedCount} variants for already-imported products`);
  }

  /**
   * Fetch and import only the products needed by orders
   * Uses bulk operations to fetch specific products by ID
   */
  private async ensureProductsExist(
    sourceShop: string,
    destShop: string,
    productIds: Set<string>,
    variantIds: Set<string>
  ): Promise<void> {
    if (productIds.size === 0) {
      console.log("  No products to fetch");
      return;
    }

    console.log(`  Need ${productIds.size} products with ${variantIds.size} variants for order line items`);

    // Check which VARIANTS are already mapped (not products)
    // We need variant mappings for draft orders, not just product mappings
    // Note: Self-mappings (where source == destination) are placeholders and need real mapping
    const unmappedVariants = Array.from(variantIds).filter((id) => {
      const destId = this.idMapper.getDestinationId(id);
      // Unmapped if: no destination ID OR destination equals source (self-mapping)
      return !destId || destId === id;
    });

    if (unmappedVariants.length === 0) {
      console.log("  All variants already mapped to destination!");
      return;
    }

    console.log(`  ${unmappedVariants.length} variants need mapping`);

    // Find which products need to be fetched
    // Products with no mapping OR self-mapping need to be imported
    const unmappedProducts = Array.from(productIds).filter((id) => {
      const destId = this.idMapper.getDestinationId(id);
      return !destId || destId === id; // No mapping or self-mapping
    });

    // Products with proper mappings (source != destination) can just have variants remapped
    const properlyMappedProducts = Array.from(productIds).filter((id) => {
      const destId = this.idMapper.getDestinationId(id);
      return destId && destId !== id; // Has mapping and not self-mapping
    });

    // If products are properly mapped, query both shops to get variant mappings
    if (properlyMappedProducts.length > 0) {
      console.log(`  ${properlyMappedProducts.length} products already imported - fetching variant mappings...`);
      await this.fetchVariantMappingsFromDestination(sourceShop, destShop, properlyMappedProducts);
    }

    if (unmappedProducts.length === 0) {
      console.log("  All products already imported - variant mappings created");
      return;
    }

    console.log(`  Fetching ${unmappedProducts.length} unmapped products via bulk query...`);

    // Build nodes query for specific product IDs
    const idsArray = unmappedProducts.map(id => `"${id}"`).join(", ");
    const query = `
      {
        nodes(ids: [${idsArray}]) {
          ... on Product {
            id
            title
            descriptionHtml
            handle
            productType
            vendor
            tags
            status
            variants(first: 250) {
              edges {
                node {
                  id
                  title
                  sku
                  price
                  barcode
                  inventoryPolicy
                }
              }
            }
          }
        }
      }
    `;

    // Fetch products via regular API (not bulk) because nodes() doesn't support bulk
    const client = await this.bulkOps.getGraphQLClient(sourceShop);
    const response = await client.query<{ nodes?: unknown[] }>(query);

    const products = response.nodes || [];

    console.log(`  Fetched ${products.length} products from source`);

    // Transform products for import
    const productsToImport: Record<string, unknown>[] = [];
    for (const product of products) {
      if (typeof product === "object" && product !== null) {
        const prod = product as Record<string, unknown>;
        const sourceId = prod["id"] as string;

        // Transform to ProductInput format (variants are NOT supported in ProductInput)
        // Shopify will auto-create a default variant when the product is created
        const input: Record<string, unknown> = {
          title: prod["title"] || "Untitled Product",
          descriptionHtml: prod["descriptionHtml"] || "",
          handle: prod["handle"],
          productType: prod["productType"] || "",
          vendor: prod["vendor"] || "",
          tags: prod["tags"] || [],
          status: prod["status"] || "ACTIVE",
        };

        productsToImport.push({
          input,
          __sourceId: sourceId
        });
      }
    }

    if (productsToImport.length === 0) {
      console.log("  No products to import");
      return;
    }

    console.log(`  Importing ${productsToImport.length} products to destination...`);

    // Import products using bulk mutation
    const PRODUCTS_IMPORT_MUTATION = `
      mutation call($input: ProductInput!) {
        productCreate(input: $input) {
          product {
            id
            variants {
              edges {
                node {
                  id
                }
              }
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    async function* toAsyncIterable<T>(items: T[]): AsyncIterable<T> {
      for (const item of items) {
        yield item;
      }
    }

    const result = await this.bulkOps.runBulkMutation(
      destShop,
      PRODUCTS_IMPORT_MUTATION,
      toAsyncIterable(productsToImport)
    );

    if (!result.success) {
      console.log(`  Warning: Product import failed: ${result.error}`);
      return;
    }

    // Parse results and create product ID mappings
    const importedSourceIds: string[] = [];
    if (result.url) {
      const response = await fetch(result.url);
      if (response.ok && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let imported = 0;
        let sampleLines: string[] = [];

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.trim()) continue;

            // Save first few lines for debugging
            if (sampleLines.length < 3) {
              sampleLines.push(line);
            }

            try {
              const result = JSON.parse(line) as {
                data?: {
                  productCreate?: {
                    product?: {
                      id?: string;
                    };
                    userErrors?: Array<{ field?: string; message: string }>;
                  };
                };
                __lineNumber?: number;
              };

              const productCreate = result.data?.productCreate;
              const product = productCreate?.product;
              const lineNumber = result.__lineNumber;

              // Get source product by line number
              const sourceProduct = lineNumber !== undefined ? productsToImport[lineNumber] : undefined;
              const sourceId = sourceProduct?.["__sourceId"] as string | undefined;

              // Handle successful product creation
              if (product?.id && sourceId) {
                this.idMapper.addMapping(sourceId, product.id, "Product");
                importedSourceIds.push(sourceId);
                imported++;
              }
              // Handle "handle already in use" error - product exists from previous run
              else if (productCreate?.userErrors && productCreate.userErrors.length > 0 && sourceId) {
                const handleError = productCreate.userErrors.find(e =>
                  e.message?.includes("Handle") && e.message?.includes("already in use")
                );
                if (handleError) {
                  if (sampleLines.length <= 1) {
                    console.log(`  Detected handle collision - product already exists (${sourceId})`);
                  }
                  // Query destination to find the product with this handle and create mapping
                  const handle = (sourceProduct?.["input"] as Record<string, unknown>)?.["handle"] as string;
                  if (handle) {
                    try {
                      const destClient = await this.bulkOps.getGraphQLClient(destShop);
                      const destQuery = `
                        {
                          productByHandle(handle: "${handle}") {
                            id
                          }
                        }
                      `;
                      const destResponse = await destClient.query<{ productByHandle?: { id?: string } }>(destQuery);
                      const destProductId = destResponse.productByHandle?.id;

                      if (destProductId) {
                        this.idMapper.addMapping(sourceId, destProductId, "Product");
                        importedSourceIds.push(sourceId);
                        if (sampleLines.length <= 1) {
                          console.log(`  Created product mapping: ${sourceId} → ${destProductId}`);
                        }
                      }
                    } catch (error) {
                      console.error(`  Failed to query destination for handle "${handle}":`, error);
                    }
                  }
                }
                // Log other errors
                if (sampleLines.length <= 3 && !handleError) {
                  console.log(`  Product creation error: ${JSON.stringify(productCreate.userErrors)}`);
                }
              }
            } catch {
              // Ignore parse errors
            }
          }
        }

        console.log(`  Imported ${imported} products successfully`);
        if (sampleLines.length > 0 && imported === 0) {
          console.log(`  Sample result lines for debugging:`);
          sampleLines.forEach((line, i) => {
            console.log(`    Line ${i + 1}: ${line.slice(0, 200)}...`);
          });
        }
      }
    }

    // After import, fetch variants from both shops and map by position
    if (importedSourceIds.length > 0) {
      console.log(`  Fetching variant mappings for ${importedSourceIds.length} imported products...`);
      await this.fetchVariantMappingsFromDestination(sourceShop, destShop, importedSourceIds);
    }
  }

  /**
   * Import orders as draft orders to destination shop
   * Uses draftOrderCreate mutation (requires write_draft_orders scope)
   *
   * @param sourceShop - Source shop domain (to fetch missing products)
   * @param destShop - Destination shop domain (where to import)
   * @param items - Exported order data
   */
  async import(
    sourceShop: string,
    destShop: string,
    items: AsyncIterable<Record<string, unknown>>
  ): Promise<void> {
    console.log("📥 Importing orders as draft orders...");

    // Step 1: Buffer all objects (Orders, DraftOrders, LineItems, DraftOrderLineItems)
    const allObjects: Record<string, unknown>[] = [];
    for await (const item of items) {
      allObjects.push(item);
    }

    console.log(`  Buffered ${allObjects.length} objects from export`);

    // Step 2: Extract product dependencies from line items
    const { productIds, variantIds } = this.extractProductDependencies(allObjects);
    console.log(`  Found ${variantIds.size} unique variants in ${productIds.size} products`);

    // Step 3: Fetch and import products if needed (to create variant mappings)
    await this.ensureProductsExist(sourceShop, destShop, productIds, variantIds);

    // Step 4: Group line items by their parent order ID
    const lineItemsByParent = this.groupLineItemsByParent(allObjects);
    console.log(`  Found line items for ${lineItemsByParent.size} orders`);

    // Step 3: Transform orders to draft order inputs
    const transformedItems: Record<string, unknown>[] = [];

    for (const obj of allObjects) {
      const id = obj["id"] as string;

      // Only process Order and DraftOrder objects (not line items)
      if (!id.includes("/Order/") && !id.includes("/DraftOrder/")) {
        continue;
      }

      // Skip line item objects
      if (id.includes("/LineItem/") || id.includes("/DraftOrderLineItem/")) {
        continue;
      }

      // Get line items for this order
      const lineItems = lineItemsByParent.get(id) || [];

      // Transform order + line items to draft order input
      const input = this.transformToDraftOrderInput(obj, lineItems);

      // Only include if we have valid line items
      if (input) {
        transformedItems.push({ input });
      }
    }

    if (transformedItems.length === 0) {
      console.log("⚠️  No orders to import (no valid line items)");
      return;
    }

    console.log(`📤 Preparing to import ${transformedItems.length} draft orders...`);

    // Upload JSONL and run bulk mutation
    // Note: Pass an async iterable, not an array
    async function* toAsyncIterable<T>(items: T[]): AsyncIterable<T> {
      for (const item of items) {
        yield item;
      }
    }

    const result = await this.bulkOps.runBulkMutation(
      destShop,
      DRAFT_ORDER_IMPORT_MUTATION,
      toAsyncIterable(transformedItems)
    );

    if (!result.success) {
      throw new Error(`Import failed: ${result.error}`);
    }

    console.log("✅ Draft orders imported successfully");

    // Extract created draft order IDs from results
    if (result.url) {
      console.log(`  Results available at: ${result.url}`);
      const imported = await this.extractCreatedIds(result.url);
      console.log(`📊 Imported ${imported} draft orders`);
    } else {
      console.log("  No results URL provided by bulk mutation");
      console.log(`📊 Bulk mutation completed (status unknown)`);
    }
  }

  /**
   * Extract created draft order IDs from bulk mutation results
   */
  private async extractCreatedIds(resultsUrl: string): Promise<number> {
    const response = await fetch(resultsUrl);
    if (!response.ok || !response.body) {
      console.log(`  Failed to fetch results: ${response.status} ${response.statusText}`);
      return 0;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let imported = 0;
    let lineCount = 0;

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
        lineCount++;

        try {
          const result = JSON.parse(line) as {
            __typename?: string;
            id?: string;
            __parentId?: string;
          };

          // Debug first few lines
          if (lineCount <= 3) {
            console.log(`  Sample result line ${lineCount}:`, JSON.stringify(result).substring(0, 200));
          }

          // Extract draft order ID from result
          if (result.__typename === "DraftOrder" && result.id) {
            imported++;
          } else if (result.id?.includes("DraftOrder")) {
            // Also count if ID contains DraftOrder (even if __typename missing)
            imported++;
          }
        } catch (err) {
          if (lineCount <= 3) {
            console.log(`  Failed to parse line ${lineCount}:`, line.substring(0, 100));
          }
        }
      }
    }

    console.log(`  Processed ${lineCount} result lines total`);
    return imported;
  }

  /**
   * Copy orders from source to destination
   * Exports from source, transforms, imports as draft orders to destination
   */
  async copy(
    sourceShop: string,
    destShop: string,
    options?: { useCache?: boolean; forceExport?: boolean }
  ): Promise<void> {
    console.log("🔄 Copying orders (as draft orders) from source to destination...");

    // Step 1: Export from source
    const exported = await this.export(sourceShop, options);

    // Step 2: Import to destination (passes source shop for dependency fetching)
    await this.import(sourceShop, destShop, exported);

    console.log("✅ Order copy completed!");
  }
}
