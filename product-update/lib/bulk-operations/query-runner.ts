/**
 * Query runner for bulk export operations
 */

import type { BulkOperation, BulkOperationResult, ResourceType } from "../../types/index.js";
import type { ShopifyAuth } from "../auth.js";
import type { ExportCache } from "../export-cache.js";
import { OperationManager } from "./operation-manager.js";
import { PollingService } from "./polling-service.js";
import { JSONLHandler } from "./jsonl-handler.js";

export class QueryRunner {
  private readonly operationManager: OperationManager;
  private readonly pollingService: PollingService;
  private readonly jsonlHandler: JSONLHandler;

  constructor(
    private readonly auth: ShopifyAuth,
    private readonly exportCache: ExportCache | undefined,
    private readonly forceCanary: boolean = false,
    private readonly debug: boolean = false
  ) {
    this.operationManager = new OperationManager(auth, forceCanary, debug);
    this.pollingService = new PollingService(auth, forceCanary);
    this.jsonlHandler = new JSONLHandler();
  }

  /**
   * Run a bulk query operation to export data
   */
  async runBulkQuery(
    shop: string,
    query: string,
    options?: {
      resourceType?: ResourceType;
      groupObjects?: boolean;
      pollInterval?: number;
      onProgress?: (operation: BulkOperation) => void;
      useCache?: boolean; // Default: false (explicit opt-in)
      forceExport?: boolean; // Force fresh export, ignore cache
    }
  ): Promise<BulkOperationResult<AsyncIterable<Record<string, unknown>>>> {
    const useCache = options?.useCache ?? false;
    const forceExport = options?.forceExport ?? false;

    // Check cache if enabled and not forcing export
    if (useCache && !forceExport && options?.resourceType && this.exportCache) {
      const cached = await this.exportCache.getLatest(shop, options.resourceType);

      if (cached) {
        const validation = this.exportCache.validate(cached, shop, options.resourceType);

        if (validation.valid) {
          const age = Math.floor(
            (Date.now() - new Date(cached.exportedAt).getTime()) / (60 * 1000)
          );
          console.log(`\n✓ Found cached export from ${shop}`);
          console.log(`  Resource: ${options.resourceType}`);
          console.log(`  Exported: ${cached.exportedAt} (${age} minutes ago)`);
          console.log(`  Objects: ${cached.objectCount} ${options.resourceType}`);
          console.log(`\n⏭️  Skipping export, using cached data...\n`);

          // Return cached data as async iterable
          return {
            success: true,
            data: this.exportCache.stream(cached),
            url: cached.jsonlPath,
          };
        } else {
          console.log(`ℹ️  Cached export found but invalid: ${validation.reason}`);
          console.log(`   Starting fresh export...\n`);
        }
      }
    }

    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

    // Start the bulk operation
    const startMutation = `
      mutation bulkOperationRunQuery($query: String!) {
        bulkOperationRunQuery(query: $query) {
          bulkOperation {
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
          userErrors {
            field
            message
          }
        }
      }
    `;

    const startResult = await client.mutate<{
      bulkOperationRunQuery: {
        bulkOperation: BulkOperation;
        userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
      };
    }>(startMutation, { query });

    const { bulkOperation, userErrors } = startResult.bulkOperationRunQuery;

    if (userErrors.length > 0) {
      // Check if error is "operation already in progress"
      const alreadyInProgressError = userErrors.find((e) =>
        e.message.toLowerCase().includes("already in progress")
      );

      if (alreadyInProgressError) {
        // Get the current bulk operation and continue polling it
        const currentOp = await this.operationManager.getCurrentBulkOperation(shop);
        if (!currentOp) {
          return {
            success: false,
            error: "Bulk operation reported as in progress but currentBulkOperation returned null",
          };
        }

        // Don't resume operations that are being canceled or already canceled
        // Keep polling until they clear
        if (currentOp.status === "CANCELING" || currentOp.status === "CANCELED") {
          console.log(
            `\n⚠️  Previous bulk operation is ${currentOp.status}, waiting for it to clear...`
          );

          // Poll until the operation clears (up to 2 minutes)
          const maxWaitTime = 120000; // 2 minutes
          const pollInterval = 5000; // 5 seconds
          const startTime = Date.now();

          while (Date.now() - startTime < maxWaitTime) {
            await new Promise(resolve => setTimeout(resolve, pollInterval));

            const checkOp = await this.operationManager.getCurrentBulkOperation(shop);
            if (!checkOp) {
              console.log(`✓ Previous operation cleared, continuing...`);
              // Operation has cleared, fall through to start new operation
              break;
            }

            if (checkOp.status !== "CANCELING" && checkOp.status !== "CANCELED") {
              console.log(`✓ Operation status changed to ${checkOp.status}, continuing...`);
              break;
            }

            console.log(`  Still ${checkOp.status}, waiting...`);
          }

          // Check one more time if operation is still blocking
          const finalCheck = await this.operationManager.getCurrentBulkOperation(shop);
          if (finalCheck && (finalCheck.status === "CANCELING" || finalCheck.status === "CANCELED")) {
            return {
              success: false,
              error: `Previous bulk operation is still ${finalCheck.status} after 2 minutes. Please try again later.`,
            };
          }

          // If we get here, operation has cleared - fall through to start new operation
        }

        console.log(
          `\n⚠️  Bulk operation already in progress (${currentOp.id}), continuing from current state...`
        );

        // Poll the existing operation
        const finalOperation = await this.pollingService.pollOperation(
          shop,
          currentOp.id,
          options?.pollInterval,
          options?.onProgress
        );

        // Continue with normal completion handling
        if (finalOperation.status !== "COMPLETED") {
          const result: BulkOperationResult<AsyncIterable<Record<string, unknown>>> = {
            success: false,
            error: `Bulk operation failed with status: ${finalOperation.status}`,
          };
          if (finalOperation.partialDataUrl) {
            return { ...result, partialDataUrl: finalOperation.partialDataUrl };
          }
          return result;
        }

        if (!finalOperation.url) {
          return {
            success: false,
            error: "Bulk operation completed but no URL was provided",
          };
        }

        // Save to cache if enabled
        if (this.exportCache && options?.resourceType) {
          try {
            await this.exportCache.save(shop, options.resourceType, finalOperation.url, {
              operationId: finalOperation.id,
              objectCount: Number(finalOperation.objectCount) || 0,
            });
          } catch (error) {
            console.warn(`⚠️  Failed to cache export: ${error}`);
            // Don't fail the operation if caching fails
          }
        }

        const data = this.jsonlHandler.streamJSONL(finalOperation.url);
        return {
          success: true,
          data,
          url: finalOperation.url,
        };
      }

      // Other errors - return as failures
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

    // Poll until completion
    const finalOperation = await this.pollingService.pollOperation(
      shop,
      bulkOperation.id,
      options?.pollInterval,
      options?.onProgress
    );

    if (finalOperation.status !== "COMPLETED") {
      const result: BulkOperationResult<AsyncIterable<Record<string, unknown>>> = {
        success: false,
        error: `Bulk operation failed with status: ${finalOperation.status}`,
      };
      if (finalOperation.partialDataUrl) {
        return { ...result, partialDataUrl: finalOperation.partialDataUrl };
      }
      return result;
    }

    if (!finalOperation.url) {
      return {
        success: false,
        error: "Bulk operation completed but no URL was provided",
      };
    }

    // Save to cache if enabled
    if (this.exportCache && options?.resourceType) {
      try {
        await this.exportCache.save(shop, options.resourceType, finalOperation.url, {
          operationId: finalOperation.id,
          objectCount: Number(finalOperation.objectCount) || 0,
        });
      } catch (error) {
        console.warn(`⚠️  Failed to cache export: ${error}`);
        // Don't fail the operation if caching fails
      }
    }

    // Return async iterable for streaming JSONL
    const data = this.jsonlHandler.streamJSONL(finalOperation.url);

    return {
      success: true,
      data,
      url: finalOperation.url,
    };
  }
}
