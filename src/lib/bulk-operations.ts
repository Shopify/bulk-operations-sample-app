/**
 * Bulk operations orchestration for Shopify Admin GraphQL API
 */

import type {
  BulkOperation,
  BulkOperationResult,
  BulkOperationStatus,
  ResourceType,
} from "../types/index.js";
import type { ShopifyAuth } from "./auth.js";
import type { ExportCache } from "./export-cache.js";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Bulk operation manager for export (bulkOperationRunQuery) and import (bulkOperationRunMutation)
 */
export class BulkOperationManager {
  constructor(
    private readonly auth: ShopifyAuth,
    private readonly exportCache?: ExportCache
  ) {}

  /**
   * Get the current bulk operation for a shop (if any)
   */
  async getCurrentBulkOperation(shop: string): Promise<BulkOperation | null> {
    const client = await this.auth.getGraphQLClient(shop);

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

    const client = await this.auth.getGraphQLClient(shop);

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
        const currentOp = await this.getCurrentBulkOperation(shop);
        if (!currentOp) {
          return {
            success: false,
            error: "Bulk operation reported as in progress but currentBulkOperation returned null",
          };
        }

        console.log(
          `\n⚠️  Bulk operation already in progress (${currentOp.id}), continuing from current state...`
        );

        // Poll the existing operation
        const finalOperation = await this.pollOperation(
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
              objectCount: finalOperation.objectCount ?? 0,
            });
          } catch (error) {
            console.warn(`⚠️  Failed to cache export: ${error}`);
            // Don't fail the operation if caching fails
          }
        }

        const data = this.streamJSONL(finalOperation.url);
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
    const finalOperation = await this.pollOperation(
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
          objectCount: finalOperation.objectCount ?? 0,
        });
      } catch (error) {
        console.warn(`⚠️  Failed to cache export: ${error}`);
        // Don't fail the operation if caching fails
      }
    }

    // Return async iterable for streaming JSONL
    const data = this.streamJSONL(finalOperation.url);

    return {
      success: true,
      data,
      url: finalOperation.url,
    };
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
    const client = await this.auth.getGraphQLClient(shop);

    // Step 1: Write data to JSONL file
    const jsonlPath = await this.writeJSONL(data);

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

      // Step 3: Upload JSONL file to staged URL
      await this.uploadToStaged(jsonlPath, target.url, target.parameters);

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
      const pathMatch = target.resourceUrl.match(/tmp\/.*$/);
      if (!pathMatch) {
        return {
          success: false,
          error: "Could not extract staged upload path from resourceUrl",
        };
      }

      const startResult = await client.mutate<{
        bulkOperationRunMutation: {
          bulkOperation: BulkOperation;
          userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
        };
      }>(bulkMutationQuery, {
        mutation,
        stagedUploadPath: pathMatch[0],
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
      const finalOperation = await this.pollOperation(
        shop,
        bulkOperation.id,
        options?.pollInterval,
        options?.onProgress
      );

      if (finalOperation.status !== "COMPLETED") {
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
   * Poll a bulk operation until completion
   */
  private async pollOperation(
    shop: string,
    operationId: string,
    pollInterval?: number,
    onProgress?: (operation: BulkOperation) => void
  ): Promise<BulkOperation> {
    const client = await this.auth.getGraphQLClient(shop);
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

  /**
   * Stream JSONL data from a URL
   */
  private async *streamJSONL(url: string): AsyncIterable<Record<string, unknown>> {
    const response = await fetch(url);

    if (!response.ok || !response.body) {
      throw new Error(`Failed to fetch JSONL: ${response.statusText}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        // Process any remaining data in buffer
        if (buffer.trim()) {
          try {
            yield JSON.parse(buffer);
          } catch {
            // Ignore malformed final line
          }
        }
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      // Process complete lines
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? ""; // Keep last incomplete line in buffer

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          try {
            yield JSON.parse(trimmed);
          } catch (error) {
            console.warn(`Failed to parse JSONL line: ${trimmed}`, error);
          }
        }
      }
    }
  }

  /**
   * Write data to JSONL file
   */
  private async writeJSONL(
    data: AsyncIterable<Record<string, unknown>> | ReadonlyArray<Record<string, unknown>>
  ): Promise<string> {
    const filename = `bulk-mutation-${randomBytes(8).toString("hex")}.jsonl`;
    const filepath = join(tmpdir(), filename);

    const lines: string[] = [];

    if (Array.isArray(data)) {
      for (const item of data) {
        lines.push(JSON.stringify(item));
      }
    } else {
      for await (const item of data) {
        lines.push(JSON.stringify(item));
      }
    }

    await writeFile(filepath, lines.join("\n"), "utf-8");

    return filepath;
  }

  /**
   * Upload JSONL file to staged URL (multipart form)
   */
  private async uploadToStaged(
    filepath: string,
    url: string,
    parameters: ReadonlyArray<{ name: string; value: string }>
  ): Promise<void> {
    const { readFile } = await import("node:fs/promises");

    const formData = new FormData();

    // Add parameters
    for (const param of parameters) {
      formData.append(param.name, param.value);
    }

    // Add file (must be last)
    const fileContent = await readFile(filepath);
    const blob = new Blob([fileContent], { type: "text/jsonl" });
    formData.append("file", blob, "bulk_mutation_input.jsonl");

    const response = await fetch(url, {
      method: "POST",
      body: formData,
    });

    if (!response.ok) {
      throw new Error(`Failed to upload to staged URL: ${response.statusText}`);
    }
  }
}
