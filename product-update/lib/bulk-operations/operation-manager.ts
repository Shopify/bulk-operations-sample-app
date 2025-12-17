/**
 * Operation manager for querying and canceling bulk operations
 */

import type { BulkOperation } from "../../types/index.js";
import type { ShopifyAuth } from "../auth.js";

export class OperationManager {
  constructor(
    private readonly auth: ShopifyAuth,
    private readonly forceCanary: boolean = false,
    private readonly debug: boolean = false
  ) {}

  /**
   * Get the current bulk operation for a shop (if any)
   */
  async getCurrentBulkOperation(shop: string): Promise<BulkOperation | null> {
    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

    const query = `
      query {
        currentBulkOperation {
          id
          status
          errorCode
          createdAt
          completedAt
          objectCount
          fileSize
          url
          partialDataUrl
        }
      }
    `;

    const result = await client.query<{ currentBulkOperation: BulkOperation | null }>(query);
    return result.currentBulkOperation;
  }

  /**
   * Get all running bulk operations (requires 2026-01 API version)
   * Includes CREATED, RUNNING, and CANCELING states
   */
  async getRunningBulkOperations(shop: string): Promise<Array<{ id: string; status: string; createdAt: string; objectCount: string }>> {
    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

    // Query for all non-terminal states (CREATED, RUNNING, CANCELING)
    const query = `
      query {
        bulkOperations(first: 10, query: "status:CREATED OR status:RUNNING OR status:CANCELING type:MUTATION") {
          edges {
            node {
              id
              status
              createdAt
              objectCount
            }
          }
        }
      }
    `;

    const result = await client.query<{
      bulkOperations: {
        edges: Array<{
          node: {
            id: string;
            status: string;
            createdAt: string;
            objectCount: string;
          };
        }>;
      };
    }>(query);

    return result.bulkOperations.edges.map(edge => edge.node);
  }

  /**
   * Get a specific bulk operation by ID using bulkOperations connection
   */
  async getBulkOperationById(shop: string, operationId: string): Promise<BulkOperation | null> {
    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

    // Extract the numeric ID from the GID (e.g., "gid://shopify/BulkOperation/123" -> "123")
    const numericId = operationId.split('/').pop();
    if (!numericId) {
      throw new Error(`Invalid operation ID format: ${operationId}`);
    }

    const query = `
      query {
        bulkOperations(first: 1, query: "id:${numericId}") {
          edges {
            node {
              id
              status
              errorCode
              createdAt
              completedAt
              objectCount
              fileSize
              url
              partialDataUrl
            }
          }
        }
      }
    `;

    const result = await client.query<{
      bulkOperations: {
        edges: Array<{
          node: BulkOperation;
        }>;
      };
    }>(query);

    const firstEdge = result.bulkOperations.edges[0];
    if (!firstEdge) {
      return null;
    }

    return firstEdge.node;
  }

  /**
   * Cancel all running bulk operations before starting a new benchmark
   */
  async cancelAllRunningOperations(shop: string): Promise<number> {
    const running = await this.getRunningBulkOperations(shop);

    if (running.length === 0) {
      return 0;
    }

    if (this.debug) {
      console.log(`Found ${running.length} running bulk operations, canceling...`);
    }

    let canceledCount = 0;
    for (const op of running) {
      const result = await this.cancelBulkOperation(shop, op.id);
      if (result.success) {
        canceledCount++;
        if (this.debug) {
          console.log(`Canceled bulk operation ${op.id}`);
        }
      } else {
        if (this.debug) {
          console.error(`Failed to cancel bulk operation ${op.id}: ${result.error}`);
        }
      }
    }

    return canceledCount;
  }

  /**
   * Cancel a running bulk operation
   */
  async cancelBulkOperation(shop: string, operationId: string): Promise<{ success: boolean; error?: string }> {
    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

    const mutation = `
      mutation bulkOperationCancel($id: ID!) {
        bulkOperationCancel(id: $id) {
          bulkOperation {
            id
            status
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    try {
      const result = await client.mutate<{
        bulkOperationCancel: {
          bulkOperation: BulkOperation | null;
          userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
        };
      }>(mutation, { id: operationId });

      const { userErrors } = result.bulkOperationCancel;

      if (userErrors.length > 0) {
        return {
          success: false,
          error: userErrors
            .map((e) => {
              const fieldPath = e.field ? e.field.join(".") : "general";
              return `${fieldPath}: ${e.message}`;
            })
            .join(", "),
        };
      }

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
