/**
 * Queue manager for bulk operations with concurrency limits and chunking
 */

import type { BulkOperationManager } from "./bulk-operations.js";
import type { MetricsCollector } from "./metrics-collector.js";

export interface BulkChunk {
  index: number;
  jsonlLines: string[];
  estimatedSizeBytes: number;
}

export interface BulkQueueConfig {
  shop: string;
  maxConcurrent: number; // Shopify limit: 5
  maxFileSizeBytes: number; // Target: ~100MB
  pollIntervalMs: number; // How often to check for free slots
  bucketCount?: number; // Optional bucket count for bulk operations
  mutation?: string; // Mutation type for calculating actual resource counts
}

export interface QueuedOperation {
  chunkIndex: number;
  operationId: string;
  status: "queued" | "running" | "completed" | "failed";
  objectCount: number;
  startTime?: number;
  endTime?: number;
  error?: string;
}

/**
 * Manages a queue of bulk operations with concurrency control
 */
export class BulkQueueManager {
  private operations: Map<string, QueuedOperation> = new Map();

  constructor(
    private readonly bulkOps: BulkOperationManager,
    private readonly config: BulkQueueConfig,
    private readonly metrics?: MetricsCollector,
    private readonly sharedState?: {
      bulkCreated: number;
      bulkOperations: Map<string, { chunkIndex: number; status: string; objectCount: number }>;
    },
    private readonly debug: boolean = false
  ) {}

  /**
   * Split workload into chunks based on file size limit AND concurrency
   * For small datasets (<100MB), split into maxConcurrent chunks to maximize parallelism
   * For large datasets, chunk by file size limit
   */
  chunkWorkload(jsonlLines: string[]): BulkChunk[] {
    // Calculate total size
    const totalSize = jsonlLines.reduce(
      (sum, line) => sum + Buffer.byteLength(line, "utf8") + 1,
      0
    );

    // Determine optimal number of chunks
    let targetChunks: number;

    if (totalSize <= this.config.maxFileSizeBytes) {
      // Small dataset: use all available concurrent slots
      targetChunks = Math.min(this.config.maxConcurrent, jsonlLines.length);
    } else {
      // Large dataset: optimize for full utilization of all concurrent slots
      // Calculate minimum chunks needed to stay under file size limit
      const minChunksBySize = Math.ceil(totalSize / this.config.maxFileSizeBytes);

      // Round up to nearest multiple of maxConcurrent to ensure all batches are full
      // Example: 700MB with 100MB limit needs 7 chunks minimum
      //   -> Round 7 up to 10 (next multiple of 5)
      //   -> Creates 10 chunks: first batch of 5×100MB, second batch of 5×40MB
      targetChunks = Math.ceil(minChunksBySize / this.config.maxConcurrent) * this.config.maxConcurrent;
    }

    // Split into equal-sized chunks by line count
    const linesPerChunk = Math.ceil(jsonlLines.length / targetChunks);
    const chunks: BulkChunk[] = [];

    for (let i = 0; i < targetChunks; i++) {
      const start = i * linesPerChunk;
      const end = Math.min(start + linesPerChunk, jsonlLines.length);
      const chunkLines = jsonlLines.slice(start, end);

      if (chunkLines.length > 0) {
        const chunkSize = chunkLines.reduce(
          (sum, line) => sum + Buffer.byteLength(line, "utf8") + 1,
          0
        );

        chunks.push({
          index: i,
          jsonlLines: chunkLines,
          estimatedSizeBytes: chunkSize,
        });
      }
    }

    return chunks;
  }

  /**
   * Get count of currently running operations (from local tracking)
   */
  getLocalRunningCount(): number {
    return Array.from(this.operations.values()).filter(
      (op) => op.status === "running"
    ).length;
  }

  /**
   * Check if there are any operations still pending or running
   */
  hasIncompleteOperations(): boolean {
    return Array.from(this.operations.values()).some(
      (op) => op.status === "running" || op.status === "queued"
    );
  }

  /**
   * Wait for a free slot (running count < maxConcurrent)
   */
  async waitForFreeSlot(): Promise<void> {
    while (true) {
      const runningCount = this.getLocalRunningCount();

      if (this.debug) {
        console.log(`Currently running: ${runningCount}/${this.config.maxConcurrent} bulk operations`);
      }

      if (runningCount < this.config.maxConcurrent) {
        return;
      }

      // Wait before checking again
      await new Promise((resolve) => setTimeout(resolve, this.config.pollIntervalMs));
    }
  }

  /**
   * Enqueue a single chunk as a bulk operation (without polling for completion)
   */
  async enqueueChunk(
    chunk: BulkChunk,
    mutation: string
  ): Promise<string> {
    // Wait for a free slot before starting
    await this.waitForFreeSlot();

    // Upload JSONL to staged URL
    const jsonlContent = chunk.jsonlLines.join("\n");
    const stagedUrl = await this.bulkOps.uploadToStagedUrl(this.config.shop, jsonlContent);

    // Start bulk operation (without polling) - use auth client with headers
    const auth = (this.bulkOps as any).auth;
    const graphqlClient = await auth.getGraphQLClient(this.config.shop);

    const bulkMutation = `
      mutation bulkOperationRunMutation($mutation: String!, $stagedUploadPath: String!) {
        bulkOperationRunMutation(
          mutation: $mutation,
          stagedUploadPath: $stagedUploadPath
        ) {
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

    // Prepare variables and extra headers for bucket count
    const variables = {
      mutation,
      stagedUploadPath: stagedUrl,
    };

    const extraHeaders: Record<string, string> = {};
    if (this.config.bucketCount) {
      extraHeaders["X-Bulk-Mutation-Bucket-Count"] = String(this.config.bucketCount);
    }

    type BulkOperationRunResult = {
      bulkOperationRunMutation: {
        bulkOperation: { id: string; status: string } | null;
        userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
      };
    };

    const result = await graphqlClient.mutate(bulkMutation, variables, extraHeaders) as BulkOperationRunResult;

    if (result.bulkOperationRunMutation.userErrors.length > 0) {
      const errors = result.bulkOperationRunMutation.userErrors.map((e: any) => e.message).join(", ");
      throw new Error(`Failed to start bulk operation: ${errors}`);
    }

    const operationId = result.bulkOperationRunMutation.bulkOperation?.id;
    if (!operationId) {
      throw new Error("Bulk operation did not return an ID");
    }

    console.log(`✓ Bulk operation started: ${operationId} (chunk ${chunk.index + 1})`);

    // Track this operation
    this.operations.set(operationId, {
      chunkIndex: chunk.index,
      operationId,
      status: "running",
      objectCount: 0,
      startTime: Date.now(),
    });

    // Initialize in shared state
    if (this.sharedState) {
      this.sharedState.bulkOperations.set(operationId, {
        chunkIndex: chunk.index,
        status: "running",
        objectCount: 0
      });
    }

    if (this.debug) {
      console.log(`✓ Chunk ${chunk.index + 1} enqueued: ${operationId}`);
    }

    return operationId;
  }

  /**
   * Process all chunks with concurrency control
   * Enqueues chunks and polls for completion in parallel to avoid deadlock
   */
  async processChunks(
    chunks: BulkChunk[],
    mutation: string,
    onEnqueueComplete?: () => void
  ): Promise<QueuedOperation[]> {
    let enqueuingComplete = false;
    const totalChunks = chunks.length;

    // Start polling in background while enqueueing
    const pollingPromise = (async () => {
      // Keep polling until all chunks are enqueued AND all operations are complete
      while (!enqueuingComplete || this.hasIncompleteOperations() || this.operations.size < totalChunks) {
        await new Promise((resolve) => setTimeout(resolve, this.config.pollIntervalMs));

        // Skip polling if no operations tracked yet
        if (this.operations.size === 0) {
          continue;
        }

        // Get all currently tracked operation IDs
        const currentOperationIds = Array.from(this.operations.keys());

        for (const operationId of currentOperationIds) {
          const op = this.operations.get(operationId);
          if (!op || op.status !== "running") continue;

          try {
            const current = await this.bulkOps.getBulkOperationById(
              this.config.shop,
              operationId
            );

            if (!current) {
              op.status = "failed";
              op.error = "Operation not found";
              continue;
            }

            // Update object count
            // For metafieldsSet, objectCount is JSONL lines, but each line contains 25 metafields
            const rawObjectCount = current.objectCount ? parseInt(current.objectCount, 10) : 0;
            const actualObjectCount = this.config.mutation === "metafieldsSet"
              ? rawObjectCount * 25
              : rawObjectCount;
            op.objectCount = actualObjectCount;

            // Update metrics and shared state
            const totalCreated = Array.from(this.operations.values()).reduce(
              (sum, operation) => sum + operation.objectCount,
              0
            );

            if (this.metrics) {
              this.metrics.recordBulk(totalCreated, operationId);
            }

            if (this.sharedState) {
              this.sharedState.bulkCreated = totalCreated;
              // Update individual operation status in shared state
              this.sharedState.bulkOperations.set(operationId, {
                chunkIndex: op.chunkIndex,
                status: op.status,
                objectCount: op.objectCount
              });
            }

            // Check if terminal
            if (
              current.status === "COMPLETED" ||
              current.status === "FAILED" ||
              current.status === "CANCELED"
            ) {
              op.status = current.status === "COMPLETED" ? "completed" : "failed";
              op.endTime = Date.now();

              if (current.status !== "COMPLETED") {
                op.error = current.errorCode || current.status;
              }

              // Calculate duration
              const durationMs = op.startTime ? op.endTime - op.startTime : 0;
              const durationSec = (durationMs / 1000).toFixed(2);

              // Update shared state with final status
              if (this.sharedState) {
                this.sharedState.bulkOperations.set(operationId, {
                  chunkIndex: op.chunkIndex,
                  status: op.status,
                  objectCount: op.objectCount
                });
              }

              // Always log completion with timing
              console.log(
                `✓ Chunk ${op.chunkIndex + 1} ${current.status}: ${op.objectCount} items (${durationSec}s)`
              );
            }
          } catch (error) {
            if (this.debug) {
              console.error(`Error polling operation ${operationId}:`, error);
            }
          }
        }
      }
    })();

    // Enqueue all chunks
    let spinnerStarted = false;
    for (const chunk of chunks) {
      await this.enqueueChunk(chunk, mutation);

      // Start spinner after first chunk is enqueued
      if (!spinnerStarted && onEnqueueComplete) {
        onEnqueueComplete();
        spinnerStarted = true;
      }
    }
    enqueuingComplete = true;

    // Wait for polling to complete
    await pollingPromise;

    return Array.from(this.operations.values());
  }


  /**
   * Get summary statistics
   */
  getSummary(): {
    totalChunks: number;
    completed: number;
    failed: number;
    totalObjectsCreated: number;
  } {
    const operations = Array.from(this.operations.values());
    return {
      totalChunks: operations.length,
      completed: operations.filter((op) => op.status === "completed").length,
      failed: operations.filter((op) => op.status === "failed").length,
      totalObjectsCreated: operations.reduce((sum, op) => sum + op.objectCount, 0),
    };
  }
}
