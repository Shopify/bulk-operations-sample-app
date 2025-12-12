/**
 * Polling service for bulk operations
 */

import type { BulkOperation, BulkOperationStatus } from "../../types/index.js";
import type { ShopifyAuth } from "../auth.js";

export class PollingService {
  constructor(
    private readonly auth: ShopifyAuth,
    private readonly forceCanary: boolean = false
  ) {}

  /**
   * Poll a bulk operation until completion
   */
  async pollOperation(
    shop: string,
    operationId: string,
    pollInterval?: number,
    onProgress?: (operation: BulkOperation) => void
  ): Promise<BulkOperation> {
    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);
    const interval = pollInterval ?? 2000;

    const pollQuery = `
      query {
        node(id: "${operationId}") {
          ... on BulkOperation {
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
    `;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const result = await client.query<{ node: BulkOperation }>(pollQuery);
      const operation = result.node;

      onProgress?.(operation);

      const finalStatuses: readonly BulkOperationStatus[] = [
        "COMPLETED",
        "FAILED",
        "CANCELED",
        "EXPIRED",
      ];

      if (finalStatuses.includes(operation.status)) {
        return operation;
      }

      // Wait before next poll
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }
}
