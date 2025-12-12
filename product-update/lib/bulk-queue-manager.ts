/**
 * Queue manager for bulk operations with concurrency limits and chunking
 *
 * This manager optimizes bulk operations by:
 * 1. Splitting workload into chunks (up to 5 for Shopify's concurrent limit)
 * 2. Running multiple bulk operations in parallel
 * 3. Managing queue slots to avoid exceeding concurrency limits
 */

import type { BulkOperationManager } from "./bulk-operations/index.js";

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
  bucketCount?: number; // Optional bucket count for speed optimization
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
  private totalChunks: number = 0;

  constructor(
    private readonly bulkOps: BulkOperationManager,
    private readonly config: BulkQueueConfig,
    private readonly debug: boolean = false
  ) {}

  /**
   * Get total chunks being processed
   */
  private getTotalChunks(): number {
    return this.totalChunks;
  }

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
      // Small dataset: use all available concurrent slots for maximum parallelism
      targetChunks = Math.min(this.config.maxConcurrent, jsonlLines.length);
    } else {
      // Large dataset: chunk by file size
      targetChunks = Math.ceil(totalSize / this.config.maxFileSizeBytes);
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
   * Wait for a free slot (running count < maxConcurrent)
   */
  async waitForFreeSlot(): Promise<void> {
    // eslint-disable-next-line no-constant-condition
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

    // Start bulk operation with bucket count header (without polling)
    const operationId = await this.bulkOps.startBulkMutation(
      this.config.shop,
      mutation,
      stagedUrl,
      this.config.bucketCount
    );

    if (this.debug) {
      console.log(`✓ Bulk chunk ${chunk.index + 1}/${this.getTotalChunks()} started`);
      console.log(`  Operation ID: ${operationId}`);
    }

    // Track this operation
    this.operations.set(operationId, {
      chunkIndex: chunk.index,
      operationId,
      status: "running",
      objectCount: 0,
      startTime: Date.now(),
    });

    return operationId;
  }

  /**
   * Process all chunks with concurrency control
   * Enqueues chunks and polls for completion in parallel to avoid deadlock
   */
  async processChunks(
    chunks: BulkChunk[],
    mutation: string,
    onProgress?: (totalCompleted: number) => void
  ): Promise<QueuedOperation[]> {
    // Set total chunks for progress display
    this.totalChunks = chunks.length;
    let enqueuingComplete = false;

    // Start polling in background while enqueueing
    const pollingPromise = (async () => {
      while (!enqueuingComplete || this.getLocalRunningCount() > 0) {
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
            op.objectCount = Number(current.objectCount) || 0;

            // Notify progress callback with total completed across all chunks
            if (onProgress) {
              const totalCompleted = Array.from(this.operations.values()).reduce(
                (sum, operation) => sum + operation.objectCount,
                0
              );
              onProgress(totalCompleted);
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

              if (this.debug) {
                console.log(
                  `✓ Chunk ${op.chunkIndex + 1} ${current.status}: ${op.objectCount} items (${durationSec}s)`
                );
              }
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
    for (const chunk of chunks) {
      await this.enqueueChunk(chunk, mutation);
    }
    enqueuingComplete = true;

    if (this.debug) {
      console.log(`\n⏳ All ${chunks.length} bulk operations started. Waiting for Shopify to process...\n`);
    }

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
