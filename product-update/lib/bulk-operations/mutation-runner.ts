/**
 * Mutation runner for bulk import operations
 */

import { unlink } from "node:fs/promises";
import type { BulkOperation, BulkOperationResult } from "../../types/index.js";
import type { ShopifyAuth } from "../auth.js";
import { PollingService } from "./polling-service.js";
import { JSONLHandler } from "./jsonl-handler.js";
import { UploadService } from "./upload-service.js";

export class MutationRunner {
  private readonly pollingService: PollingService;
  private readonly jsonlHandler: JSONLHandler;
  private readonly uploadService: UploadService;

  constructor(
    private readonly auth: ShopifyAuth,
    private readonly forceCanary: boolean = false,
    private readonly debug: boolean = false
  ) {
    this.pollingService = new PollingService(auth, forceCanary);
    this.jsonlHandler = new JSONLHandler();
    this.uploadService = new UploadService(auth, forceCanary, debug);
  }

  /**
   * Run a bulk mutation operation to import data
   */
  async runBulkMutation(
    shop: string,
    mutation: string,
    data: AsyncIterable<Record<string, unknown>> | ReadonlyArray<Record<string, unknown>>,
    options?: {
      pollInterval?: number;
      onProgress?: (operation: BulkOperation) => void;
    }
  ): Promise<BulkOperationResult<BulkOperation>> {
    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

    // Step 1: Write data to JSONL file
    const jsonlPath = await this.jsonlHandler.writeJSONL(data);

    try {
      // Step 2: Get staged upload URL
      const stagedUploadMutation = `
        mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
          stagedUploadsCreate(input: $input) {
            stagedTargets {
              url
              resourceUrl
              parameters {
                name
                value
              }
            }
            userErrors {
              field
              message
            }
          }
        }
      `;

      const uploadResult = await client.mutate<{
        stagedUploadsCreate: {
          stagedTargets: ReadonlyArray<{
            url: string;
            resourceUrl: string;
            parameters: ReadonlyArray<{ name: string; value: string }>;
          }>;
          userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
        };
      }>(stagedUploadMutation, {
        input: [
          {
            resource: "BULK_MUTATION_VARIABLES",
            filename: "bulk_mutation_input.jsonl",
            mimeType: "text/jsonl",
            httpMethod: "POST",
          },
        ],
      });

      const { stagedTargets, userErrors } = uploadResult.stagedUploadsCreate;

      if (userErrors.length > 0 || stagedTargets.length === 0) {
        return {
          success: false,
          error:
            userErrors.length > 0
              ? userErrors
                  .map((e) => {
                    const fieldPath = e.field ? e.field.join(".") : "general";
                    return `${fieldPath}: ${e.message}`;
                  })
                  .join(", ")
              : "No staged upload target returned",
        };
      }

      const target = stagedTargets[0];
      if (!target) {
        return { success: false, error: "No staged upload target available" };
      }

      // Debug: Log full target object
      if (this.debug) {
        console.log(`\n🔍 Debug: Staged upload target:`, JSON.stringify(target, null, 2));
      }

      // Step 3: Upload JSONL file to staged URL
      await this.uploadService.uploadToStaged(jsonlPath, target.url, target.parameters);

      // Step 4: Run bulk mutation
      const bulkMutationQuery = `
        mutation bulkOperationRunMutation($mutation: String!, $stagedUploadPath: String!) {
          bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $stagedUploadPath) {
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

      // Extract path from resourceUrl (format: "tmp/shop-id/bulk/uuid/filename")
      if (this.debug) {
        console.log(`\n🔍 Debug: resourceUrl = ${target.resourceUrl}`);
      }

      // Try to extract path - it might be in the parameters or part of the URL
      let stagedPath: string;

      // Check if resourceUrl has the path
      const pathMatch = target.resourceUrl.match(/tmp\/.*$/);
      if (pathMatch) {
        stagedPath = pathMatch[0];
        if (this.debug) {
          console.log(`✓ Extracted path from resourceUrl: ${stagedPath}\n`);
        }
      } else {
        // resourceUrl might be just the base, check parameters for the path
        const keyParam = target.parameters.find(p => p.name === "key");
        if (keyParam && keyParam.value.startsWith("tmp/")) {
          stagedPath = keyParam.value;
          if (this.debug) {
            console.log(`✓ Extracted path from key parameter: ${stagedPath}\n`);
          }
        } else {
          return {
            success: false,
            error: `Could not extract staged upload path from resourceUrl: ${target.resourceUrl}`,
          };
        }
      }

      const startResult = await client.mutate<{
        bulkOperationRunMutation: {
          bulkOperation: BulkOperation;
          userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
        };
      }>(bulkMutationQuery, {
        mutation,
        stagedUploadPath: stagedPath,
      });

      const { bulkOperation, userErrors: mutationErrors } =
        startResult.bulkOperationRunMutation;

      if (mutationErrors.length > 0) {
        return {
          success: false,
          error: mutationErrors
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
        console.error(`\n❌ Bulk mutation FAILED`);
        console.error(`   Status: ${finalOperation.status}`);
        if (finalOperation.url) {
          console.error(`   Results URL: ${finalOperation.url}`);
          console.error(`   Download results to see error details`);
        }
        if (finalOperation.partialDataUrl) {
          console.error(`   Partial Data URL: ${finalOperation.partialDataUrl}\n`);
        }

        const result: BulkOperationResult<BulkOperation> = {
          success: false,
          error: `Bulk mutation failed with status: ${finalOperation.status}`,
        };
        if (finalOperation.partialDataUrl) {
          return { ...result, partialDataUrl: finalOperation.partialDataUrl };
        }
        return result;
      }

      return {
        success: true,
        data: finalOperation,
        url: finalOperation.url ?? "",
      };
    } finally {
      // Clean up temp file
      await unlink(jsonlPath).catch(() => {
        /* ignore cleanup errors */
      });
    }
  }

  /**
   * Start a bulk mutation without polling (for use with BulkQueueManager)
   * Returns the operation ID immediately
   *
   * @param shop - Shop domain
   * @param mutation - GraphQL mutation string
   * @param stagedUploadPath - Path from stagedUploadsCreate
   * @param bucketCount - Optional bucket count for speed optimization
   * @returns Operation ID
   */
  async startBulkMutation(
    shop: string,
    mutation: string,
    stagedUploadPath: string,
    bucketCount?: number
  ): Promise<string> {
    const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

    const bulkMutationQuery = `
      mutation bulkOperationRunMutation($mutation: String!, $stagedUploadPath: String!) {
        bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $stagedUploadPath) {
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

    // Prepare extra headers for bucket count
    const extraHeaders: Record<string, string> = {};
    if (bucketCount) {
      extraHeaders["X-Bulk-Mutation-Bucket-Count"] = String(bucketCount);
      if (this.debug) {
        console.log(`✓ Setting X-Bulk-Mutation-Bucket-Count header: ${bucketCount}`);
      }
    }

    type BulkOperationRunResult = {
      bulkOperationRunMutation: {
        bulkOperation: { id: string; status: string } | null;
        userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
      };
    };

    const result = (await client.mutate(
      bulkMutationQuery,
      { mutation, stagedUploadPath },
      extraHeaders
    )) as BulkOperationRunResult;

    if (result.bulkOperationRunMutation.userErrors.length > 0) {
      const errors = result.bulkOperationRunMutation.userErrors
        .map((e) => e.message)
        .join(", ");
      throw new Error(`Failed to start bulk operation: ${errors}`);
    }

    const operationId = result.bulkOperationRunMutation.bulkOperation?.id;
    if (!operationId) {
      throw new Error("Bulk operation did not return an ID");
    }

    return operationId;
  }
}
