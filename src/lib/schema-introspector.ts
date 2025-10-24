/**
 * Schema introspection for building dependency graphs and understanding resource relationships
 */

import type { ResourceType, ResourceDependency } from "../types/index.js";

/**
 * Represents a field in the GraphQL schema
 */
export interface SchemaField {
  readonly name: string;
  readonly type: string;
  readonly isConnection: boolean;
  readonly isRequired: boolean;
  readonly description?: string;
}

/**
 * Represents a GraphQL type with its fields
 */
export interface SchemaType {
  readonly name: string;
  readonly fields: readonly SchemaField[];
  readonly implements: readonly string[];
}

/**
 * Schema introspection results for a resource
 */
export interface IntrospectionResult {
  readonly resourceType: ResourceType;
  readonly queryType: SchemaType;
  readonly mutationInputType: SchemaType;
  readonly relatedTypes: readonly SchemaType[];
  readonly dependencies: readonly string[]; // Other resource types this depends on
}

/**
 * Schema introspector that uses shopify-dev MCP tools to understand resource structure
 */
export class SchemaIntrospector {
  private introspectionCache: Map<ResourceType, IntrospectionResult> = new Map();

  /**
   * Initialize by calling learn_shopify_api
   */
  async initialize(): Promise<void> {
    // In production, this would call the MCP tool
    // For now, we'll use hardcoded schema knowledge as a starting point
    console.log("Schema introspection initialized");
  }

  /**
   * Introspect schema for a specific resource type
   */
  async introspectResource(resourceType: ResourceType): Promise<IntrospectionResult> {
    // Check cache first
    const cached = this.introspectionCache.get(resourceType);
    if (cached) {
      return cached;
    }

    // In production, this would use MCP tools to introspect the actual schema
    // For now, return hardcoded results based on common Shopify patterns
    const result = await this.getHardcodedIntrospection(resourceType);

    this.introspectionCache.set(resourceType, result);
    return result;
  }

  /**
   * Build dependency graph for all requested resources
   */
  async buildDependencyGraph(
    resourceTypes: readonly ResourceType[]
  ): Promise<Map<ResourceType, ResourceDependency>> {
    const graph = new Map<ResourceType, ResourceDependency>();

    for (const resourceType of resourceTypes) {
      const introspection = await this.introspectResource(resourceType);

      // Map introspection dependencies to ResourceTypes
      const dependsOn = introspection.dependencies
        .map((dep) => this.mapTypeToResource(dep))
        .filter((r): r is ResourceType => r !== null);

      // Extract related resource names from query type fields
      const relatedResources = introspection.queryType.fields
        .filter((f) => f.isConnection)
        .map((f) => f.name);

      graph.set(resourceType, {
        resource: resourceType,
        dependsOn,
        relatedResources,
      });
    }

    return graph;
  }

  /**
   * Perform topological sort to determine safe creation order
   */
  topologicalSort(graph: Map<ResourceType, ResourceDependency>): readonly ResourceType[] {
    const sorted: ResourceType[] = [];
    const visited = new Set<ResourceType>();
    const temp = new Set<ResourceType>();

    const visit = (resource: ResourceType): void => {
      if (temp.has(resource)) {
        throw new Error(`Circular dependency detected involving ${resource}`);
      }

      if (visited.has(resource)) {
        return;
      }

      temp.add(resource);

      const deps = graph.get(resource);
      if (deps) {
        for (const dep of deps.dependsOn) {
          visit(dep);
        }
      }

      temp.delete(resource);
      visited.add(resource);
      sorted.push(resource);
    };

    for (const resource of graph.keys()) {
      if (!visited.has(resource)) {
        visit(resource);
      }
    }

    return sorted;
  }

  /**
   * Get query fields for a resource type
   */
  async getQueryFields(resourceType: ResourceType): Promise<readonly string[]> {
    const introspection = await this.introspectResource(resourceType);
    return introspection.queryType.fields.map((f) => f.name);
  }

  /**
   * Get mutation input fields for a resource type
   */
  async getMutationInputFields(resourceType: ResourceType): Promise<readonly string[]> {
    const introspection = await this.introspectResource(resourceType);
    return introspection.mutationInputType.fields.map((f) => f.name);
  }

  /**
   * Check if a field is writable (exists in mutation input)
   */
  async isWritableField(resourceType: ResourceType, fieldName: string): Promise<boolean> {
    const mutationFields = await this.getMutationInputFields(resourceType);
    return mutationFields.includes(fieldName);
  }

  /**
   * Map a GraphQL type name to a ResourceType
   */
  private mapTypeToResource(typeName: string): ResourceType | null {
    const mapping: Record<string, ResourceType> = {
      Product: "products",
      Customer: "customers",
      Order: "orders",
      DiscountNode: "discounts",
      DiscountAutomatic: "discounts",
      DiscountCode: "discounts",
      Page: "content",
      Blog: "content",
      Article: "content",
    };

    return mapping[typeName] ?? null;
  }

  /**
   * Hardcoded schema introspection results
   * In production, this would be replaced with actual MCP tool calls
   */
  private async getHardcodedIntrospection(
    resourceType: ResourceType
  ): Promise<IntrospectionResult> {
    switch (resourceType) {
      case "products":
        return {
          resourceType: "products",
          queryType: {
            name: "Product",
            fields: [
              { name: "id", type: "ID!", isConnection: false, isRequired: true },
              { name: "title", type: "String!", isConnection: false, isRequired: true },
              { name: "descriptionHtml", type: "HTML", isConnection: false, isRequired: false },
              { name: "handle", type: "String", isConnection: false, isRequired: false },
              { name: "productType", type: "String", isConnection: false, isRequired: false },
              { name: "vendor", type: "String", isConnection: false, isRequired: false },
              { name: "tags", type: "[String!]!", isConnection: false, isRequired: false },
              { name: "status", type: "ProductStatus", isConnection: false, isRequired: true },
              {
                name: "variants",
                type: "ProductVariantConnection",
                isConnection: true,
                isRequired: true,
              },
              {
                name: "images",
                type: "ImageConnection",
                isConnection: true,
                isRequired: false,
              },
              {
                name: "metafields",
                type: "MetafieldConnection",
                isConnection: true,
                isRequired: false,
              },
              {
                name: "collections",
                type: "CollectionConnection",
                isConnection: true,
                isRequired: true,
              },
            ],
            implements: ["Node", "HasMetafields"],
          },
          mutationInputType: {
            name: "ProductInput",
            fields: [
              { name: "title", type: "String", isConnection: false, isRequired: false },
              {
                name: "descriptionHtml",
                type: "String",
                isConnection: false,
                isRequired: false,
              },
              { name: "handle", type: "String", isConnection: false, isRequired: false },
              { name: "productType", type: "String", isConnection: false, isRequired: false },
              { name: "vendor", type: "String", isConnection: false, isRequired: false },
              { name: "tags", type: "[String!]", isConnection: false, isRequired: false },
              { name: "status", type: "ProductStatus", isConnection: false, isRequired: false },
              {
                name: "collectionsToJoin",
                type: "[ID!]",
                isConnection: false,
                isRequired: false,
              },
            ],
            implements: [],
          },
          relatedTypes: [],
          dependencies: [], // Products don't depend on other resources
        };

      case "customers":
        return {
          resourceType: "customers",
          queryType: {
            name: "Customer",
            fields: [
              { name: "id", type: "ID!", isConnection: false, isRequired: true },
              { name: "email", type: "String", isConnection: false, isRequired: false },
              { name: "firstName", type: "String", isConnection: false, isRequired: false },
              { name: "lastName", type: "String", isConnection: false, isRequired: false },
              { name: "phone", type: "String", isConnection: false, isRequired: false },
              { name: "tags", type: "[String!]!", isConnection: false, isRequired: false },
              {
                name: "addresses",
                type: "MailingAddressConnection",
                isConnection: true,
                isRequired: true,
              },
            ],
            implements: ["Node", "HasMetafields"],
          },
          mutationInputType: {
            name: "CustomerInput",
            fields: [
              { name: "email", type: "String", isConnection: false, isRequired: false },
              { name: "firstName", type: "String", isConnection: false, isRequired: false },
              { name: "lastName", type: "String", isConnection: false, isRequired: false },
              { name: "phone", type: "String", isConnection: false, isRequired: false },
              { name: "tags", type: "[String!]", isConnection: false, isRequired: false },
            ],
            implements: [],
          },
          relatedTypes: [],
          dependencies: [], // Customers don't depend on other resources
        };

      case "orders":
        return {
          resourceType: "orders",
          queryType: {
            name: "Order",
            fields: [
              { name: "id", type: "ID!", isConnection: false, isRequired: true },
              { name: "name", type: "String!", isConnection: false, isRequired: true },
              {
                name: "customer",
                type: "Customer",
                isConnection: false,
                isRequired: false,
              },
              {
                name: "lineItems",
                type: "LineItemConnection",
                isConnection: true,
                isRequired: true,
              },
            ],
            implements: ["Node"],
          },
          mutationInputType: {
            name: "OrderInput",
            fields: [], // Orders typically don't support bulk mutation
            implements: [],
          },
          relatedTypes: [],
          dependencies: [], // Orders use runtime dependency discovery (export-first pattern)
        };

      case "discounts":
        return {
          resourceType: "discounts",
          queryType: {
            name: "DiscountNode",
            fields: [
              { name: "id", type: "ID!", isConnection: false, isRequired: true },
              { name: "title", type: "String", isConnection: false, isRequired: false },
            ],
            implements: ["Node"],
          },
          mutationInputType: {
            name: "DiscountAutomaticInput",
            fields: [
              { name: "title", type: "String", isConnection: false, isRequired: false },
            ],
            implements: [],
          },
          relatedTypes: [],
          dependencies: ["Product"], // Discounts may reference products
        };

      case "content":
        return {
          resourceType: "content",
          queryType: {
            name: "Page",
            fields: [
              { name: "id", type: "ID!", isConnection: false, isRequired: true },
              { name: "title", type: "String!", isConnection: false, isRequired: true },
              { name: "body", type: "HTML", isConnection: false, isRequired: false },
            ],
            implements: ["Node"],
          },
          mutationInputType: {
            name: "PageInput",
            fields: [
              { name: "title", type: "String", isConnection: false, isRequired: false },
              { name: "body", type: "String", isConnection: false, isRequired: false },
            ],
            implements: [],
          },
          relatedTypes: [],
          dependencies: [], // Content doesn't depend on other resources
        };

      default:
        throw new Error(`Unknown resource type: ${resourceType}`);
    }
  }
}
