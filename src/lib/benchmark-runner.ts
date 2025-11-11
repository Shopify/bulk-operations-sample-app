/**
 * Benchmark runner coordinating sync and bulk API tests
 */

import type { ShopifyAuth } from "./auth.js";
import type { BulkOperationManager } from "./bulk-operations.js";
import type { MetricsCollector, BenchmarkResults } from "./metrics-collector.js";
import { RateLimiter } from "./rate-limiter.js";
import { ProductWorkload } from "../workloads/product-workload.js";
import chalk from "chalk";
import ora from "ora";

export interface BenchmarkConfig {
  shop: string;
  workload: string;
  resourceCount: number;
  enableSync: boolean;
  enableBulk: boolean;
}

interface SharedBenchmarkState {
  bulkCreated: number;
  bulkTotal: number;
  bulkStatus: string;
  syncCreated: number;
  syncTotal: number;
  syncConcurrency: number;
  syncThrottles: number;
}

/**
 * Coordinates benchmark execution across sync and bulk API paths
 */
export class BenchmarkRunner {
  constructor(
    private readonly auth: ShopifyAuth,
    private readonly bulkOps: BulkOperationManager,
    private readonly metrics: MetricsCollector,
    private readonly debug: boolean = false
  ) {}

  /**
   * Run the complete benchmark
   */
  async run(config: BenchmarkConfig): Promise<BenchmarkResults> {
    const { shop, workload, resourceCount, enableSync, enableBulk } = config;

    // Create workload generator
    const workloadGen = this.createWorkload(workload, resourceCount);

    console.log(chalk.bold.yellow("🚀 Starting Benchmark...\n"));

    // Cancel any running bulk operations first
    if (enableBulk) {
      console.log(chalk.blue("🔍 Checking for running bulk operations..."));
      const canceled = await this.bulkOps.cancelAllRunningOperations(shop);
      if (canceled > 0) {
        console.log(chalk.yellow(`⚠️  Canceled ${canceled} running bulk operation(s)`));
        console.log(chalk.blue("⏳ Waiting for cancellations to complete..."));

        // Poll until no running operations remain
        let stillRunning = true;
        let attempts = 0;
        const maxAttempts = 30; // 30 seconds max

        while (stillRunning && attempts < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          const running = await this.bulkOps.getRunningBulkOperations(shop);
          stillRunning = running.length > 0;
          attempts++;

          if (stillRunning && this.debug) {
            console.log(`  Still ${running.length} operation(s) running...`);
          }
        }

        if (stillRunning) {
          console.log(chalk.red(`⚠️  Warning: Some operations still running after ${maxAttempts}s, proceeding anyway\n`));
        } else {
          console.log(chalk.green(`✓ All operations canceled\n`));
        }
      } else {
        console.log(chalk.green("✓ No running bulk operations found\n"));
      }
    }

    // Shared state for spinner updates
    const sharedState = {
      bulkCreated: 0,
      bulkTotal: resourceCount,
      bulkStatus: "initializing",
      syncCreated: 0,
      syncTotal: resourceCount,
      syncConcurrency: 100,
      syncThrottles: 0
    };

    // Shared spinner for both methods
    const spinner = ora("Initializing...").start();

    // Start spinner update loop
    const updateInterval = setInterval(() => {
      const bulkText = enableBulk ? `Bulk: ${sharedState.bulkCreated}/${sharedState.bulkTotal} (${sharedState.bulkStatus})` : "";
      const syncText = enableSync ? `Sync: ${sharedState.syncCreated}/${sharedState.syncTotal} (concurrency: ${sharedState.syncConcurrency}, throttles: ${sharedState.syncThrottles})` : "";
      const separator = enableBulk && enableSync ? " | " : "";
      spinner.text = bulkText + separator + syncText;
    }, 250);

    try {
      // Start bulk operations first (with retry logic)
      let bulkStarted = false;
      if (enableBulk) {
        const maxRetries = 5;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          try {
            // Try to start bulk operations
            await this.startBulkOperations(shop, workloadGen, sharedState);
            bulkStarted = true;
            console.log(chalk.green("✓ Bulk operations started successfully\n"));
            break;
          } catch (error: any) {
            if (error.message?.includes("already in progress")) {
              console.log(chalk.yellow(`⚠️  Bulk operations still in progress, waiting... (attempt ${attempt}/${maxRetries})`));

              // Cancel any remaining operations
              await this.bulkOps.cancelAllRunningOperations(shop);

              // Wait longer between retries
              await new Promise(resolve => setTimeout(resolve, 5000));
            } else {
              // Different error, re-throw
              throw error;
            }
          }
        }

        if (!bulkStarted) {
          throw new Error("Failed to start bulk operations after multiple retries");
        }
      }

      // Now start sync in parallel with bulk operations
      const promises: Promise<void>[] = [];

      if (enableBulk && bulkStarted) {
        promises.push(this.pollBulkOperations(shop, sharedState));
      }

      if (enableSync) {
        promises.push(this.runSyncBenchmark(shop, workloadGen, sharedState));
      }

      await Promise.all(promises);

      clearInterval(updateInterval);
      spinner.succeed(chalk.green("✅ Benchmark complete"));

      // Save and return results
      return await this.metrics.save();
    } catch (error) {
      clearInterval(updateInterval);
      spinner.fail(chalk.red("❌ Benchmark failed"));
      throw error;
    }
  }

  /**
   * Create workload generator based on type
   */
  private createWorkload(type: string, count: number): ProductWorkload {
    if (type === "products") {
      return new ProductWorkload(count);
    }
    // Add more workload types here
    throw new Error(`Unknown workload type: ${type}`);
  }

  /**
   * Run synchronous API benchmark with adaptive concurrency
   */
  private async runSyncBenchmark(
    shop: string,
    workload: ProductWorkload,
    sharedState: SharedBenchmarkState
  ): Promise<void> {
    this.metrics.startSync();

    const client = await this.auth.getGraphQLClient(shop);
    const rateLimiter = new RateLimiter();

    let created = 0;
    let errors = 0;

    const mutation = `
      mutation productCreate($input: ProductInput!) {
        productCreate(input: $input) {
          product {
            id
            title
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    try {
      // Create operation queue
      const operations: Array<() => Promise<void>> = [];

      for (const item of workload.generateSync()) {
        operations.push(async () => {
          let retryCount = 0;
          let success = false;

          while (!success) {
            // Wait for rate limit availability (productCreate is typically 10-15 cost)
            await rateLimiter.wait(1); // Use minimal estimate to maximize throughput

            try {
              const result = await client.mutate<{
                productCreate: {
                  product: { id: string; title: string } | null;
                  userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
                };
                extensions?: {
                  cost?: {
                    throttleStatus?: {
                      currentlyAvailable?: number;
                      restoreRate?: number;
                      maximumAvailable?: number;
                    };
                  };
                };
              }>(mutation, { input: item });

              // Update rate limiter with actual costs from response
              if (result.extensions?.cost?.throttleStatus) {
                rateLimiter.updateFromResponse(result.extensions.cost.throttleStatus);
              } else {
                // Log if throttle status is missing
                if (this.debug) {
                  console.log("⚠️ No throttle status in response:", result.extensions);
                }
              }

              if (result.productCreate.userErrors.length === 0 && result.productCreate.product) {
                created++;
              } else {
                errors++;
                this.metrics.recordSyncError();

                if (this.debug) {
                  console.error("Sync API error:", result.productCreate.userErrors);
                }
              }

              // Always update progress (created + errors = total attempted)
              sharedState.syncCreated = created + errors;
              this.metrics.recordSync(created + errors);
              success = true;
            } catch (error: any) {
              // Check if this is a throttle error
              const isThrottled = error.message?.includes("Throttled") ||
                                 error.body?.errors?.graphQLErrors?.some((e: any) =>
                                   e.message?.includes("Throttled"));

              if (isThrottled) {
                retryCount++;
                this.metrics.recordSyncThrottle();

                // Exponential backoff for throttled requests
                const backoffMs = Math.min(1000 * Math.pow(2, retryCount), 10000);
                if (this.debug) {
                  console.log(`⚠️ Sync throttled, retrying in ${backoffMs}ms (attempt ${retryCount})`);
                }
                await new Promise((resolve) => setTimeout(resolve, backoffMs));
                // Continue retry loop
              } else {
                // Non-throttle error - count it and exit retry loop
                errors++;
                this.metrics.recordSyncError();

                // Update progress
                sharedState.syncCreated = created + errors;
                this.metrics.recordSync(created + errors);

                if (this.debug) {
                  console.error(`Sync API error:`, error);
                }
                success = true;
              }
            }
          }
        });
      }

      // Run operations with adaptive concurrency
      await this.runAdaptiveConcurrency(operations, rateLimiter, sharedState);
    } catch (error) {
      console.error(chalk.red("❌ Sync API benchmark failed:"), error);
      throw error;
    }
  }

  /**
   * Run operations with adaptive concurrency based on rate limit feedback
   */
  private async runAdaptiveConcurrency(
    operations: Array<() => Promise<void>>,
    rateLimiter: RateLimiter,
    sharedState: SharedBenchmarkState
  ): Promise<void> {
    let concurrency = 100; // Start aggressive to consume burst capacity
    const MIN_CONCURRENCY = 10;
    const MAX_CONCURRENCY = 500; // Allow very high concurrency

    const executing: Promise<void>[] = [];
    let operationIndex = 0;
    let completedCount = 0;
    let lastAdjustment = Date.now();
    let lastIncrease = 0;
    const ADJUSTMENT_INTERVAL = 250; // Check very frequently (every 250ms)
    const INCREASE_COOLDOWN = 20000; // Wait 20 seconds after increase before increasing again

    // Track events for persistence
    let lastRateLimitLogTime = 0;

    // Setup rate limit callback to log throttle events (max once per second)
    rateLimiter.onRateLimit((utilizationPercent: number, isThrottled: boolean) => {
      if (isThrottled) {
        const now = Date.now();
        if (now - lastRateLimitLogTime >= 1000) {
          console.log(`\n${chalk.yellow(`⚠️  Rate limit hit (${utilizationPercent.toFixed(1)}% capacity remaining)`)}`);
          lastRateLimitLogTime = now;
        }
      }
    });

    const adjustConcurrency = () => {
      const signal = rateLimiter.getConcurrencySignal();
      const now = Date.now();

      if (now - lastAdjustment < ADJUSTMENT_INTERVAL) {
        return; // Don't adjust too frequently
      }

      // Update shared state
      const state = rateLimiter.getThrottleState();
      sharedState.syncConcurrency = concurrency;
      sharedState.syncThrottles = state.consecutiveThrottles;

      if (signal === "increase" && concurrency < MAX_CONCURRENCY) {
        // Check if we've waited long enough since last increase
        if (now - lastIncrease >= INCREASE_COOLDOWN) {
          // Increase by 5
          const oldConcurrency = concurrency;
          concurrency = Math.min(MAX_CONCURRENCY, concurrency + 5);
          rateLimiter.resetAdaptiveTracking();
          lastAdjustment = now;
          lastIncrease = now;
          sharedState.syncConcurrency = concurrency;

          // Log every concurrency increase
          console.log(`\n${chalk.green(`⬆️  Increased concurrency: ${oldConcurrency} → ${concurrency}`)}`);
        }
      } else if (signal === "decrease" && concurrency > MIN_CONCURRENCY) {
        // Decrease by 5
        const oldConcurrency = concurrency;
        concurrency = Math.max(MIN_CONCURRENCY, concurrency - 5);
        rateLimiter.resetAdaptiveTracking();
        lastAdjustment = now;
        sharedState.syncConcurrency = concurrency;

        // Log every concurrency decrease
        console.log(`\n${chalk.red(`⬇️  Decreased concurrency: ${oldConcurrency} → ${concurrency} (rate limit pressure)`)}`);
      }
    };

    while (operationIndex < operations.length || executing.length > 0) {
      // Start new operations up to current concurrency limit
      while (executing.length < concurrency && operationIndex < operations.length) {
        const operation = operations[operationIndex++];
        if (!operation) continue;

        const promise = operation()
          .then(() => {
            completedCount++;
            executing.splice(executing.indexOf(promise), 1);
          })
          .catch((error) => {
            completedCount++;
            executing.splice(executing.indexOf(promise), 1);
            if (this.debug) {
              console.error(`Operation failed: ${error}`);
            }
          });

        executing.push(promise);
      }

      // Wait for at least one operation to complete
      if (executing.length > 0) {
        await Promise.race(executing);

        // Check if we should adjust concurrency
        adjustConcurrency();
      }
    }
  }

  // Store operation IDs and chunks for polling
  private bulkOperationData: Array<{ operationId: string; chunkSize: number; index: number }> = [];

  /**
   * Start bulk operations (upload and initiate, but don't poll)
   */
  private async startBulkOperations(
    shop: string,
    workload: ProductWorkload,
    sharedState: SharedBenchmarkState
  ): Promise<void> {
    this.metrics.startBulk();
    sharedState.bulkStatus = "uploading";

    // Generate JSONL for bulk mutation
    const jsonlLines = workload.generateBulk();

    // Split into 5 chunks for concurrent operations
    const chunks = this.splitIntoChunks(jsonlLines, 5);
    this.bulkOperationData = [];

    // Start all 5 operations
    const startPromises = chunks.map(async (chunk, index) => {
      if (chunk.length === 0) return;

      // Upload JSONL to staged URL
      if (this.debug) {
        console.log(`\n[Bulk ${index + 1}] Uploading ${chunk.length} products...`);
      }
      const stagedUrl = await this.bulkOps.uploadToStagedUrl(shop, chunk.join("\n"));
      if (this.debug) {
        console.log(`[Bulk ${index + 1}] Upload complete: ${stagedUrl}`);
      }

      // Start bulk mutation
      if (this.debug) {
        console.log(`[Bulk ${index + 1}] Starting mutation for shop: ${shop}`);
        console.log(`[Bulk ${index + 1}] Using staged URL: ${stagedUrl}`);
      }

      const mutation = `
        mutation productCreateBulk($stagedUploadPath: String!) {
          bulkOperationRunMutation(
            mutation: "mutation productCreate($input: ProductInput!) { productCreate(input: $input) { product { id } userErrors { message } } }",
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

      const client = await this.auth.getGraphQLClient(shop);
      const result = await client.mutate<{
        bulkOperationRunMutation: {
          bulkOperation: { id: string; status: string } | null;
          userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
        };
      }>(mutation, { stagedUploadPath: stagedUrl });

      if (result.bulkOperationRunMutation.userErrors.length > 0) {
        const errorMsg = `Bulk operation ${index + 1} failed: ${result.bulkOperationRunMutation.userErrors.map((e) => e.message).join(", ")}`;
        throw new Error(errorMsg);
      }

      const operationId = result.bulkOperationRunMutation.bulkOperation?.id;
      if (!operationId) {
        throw new Error(`Bulk operation ${index + 1} did not return an ID`);
      }

      if (this.debug) {
        console.log(`[Bulk ${index + 1}] Started operation: ${operationId}`);
      }

      this.bulkOperationData.push({ operationId, chunkSize: chunk.length, index });
    });

    await Promise.all(startPromises);
    sharedState.bulkStatus = "running";
  }

  /**
   * Poll bulk operations until completion
   */
  private async pollBulkOperations(
    shop: string,
    sharedState: SharedBenchmarkState
  ): Promise<void> {
    let totalErrors = 0;

    // Track progress for each operation
    const progressCounts = new Map<string, number>();
    this.bulkOperationData.forEach(({ operationId }) => {
      progressCounts.set(operationId, 0);
    });

    // Track last recorded total across all operations
    let lastRecordedTotal = 0;

    const pollingPromises = this.bulkOperationData.map(async ({ operationId, chunkSize, index }) => {
      let completed = false;
      let created = 0;
      let errors = 0;

      while (!completed) {
        await new Promise((resolve) => setTimeout(resolve, 2000)); // Poll every 2 seconds

        // Retry logic for throttled requests - retry indefinitely with backoff
        let current = null;
        let retryCount = 0;

        while (!current) {
          try {
            current = await this.bulkOps.getBulkOperationById(shop, operationId);
          } catch (error: any) {
            const isThrottled = error.message?.includes("Throttled") ||
                               error.body?.errors?.graphQLErrors?.some((e: any) =>
                                 e.message?.includes("Throttled"));

            if (isThrottled) {
              retryCount++;
              const backoffMs = Math.min(1000 * Math.pow(2, retryCount), 30000); // Exponential backoff, max 30s
              if (this.debug) {
                console.log(`⚠️ Bulk operation ${index + 1} polling throttled, retrying in ${backoffMs}ms (attempt ${retryCount})`);
              }
              await new Promise((resolve) => setTimeout(resolve, backoffMs));
            } else {
              throw error; // Not a throttle error - fail fast
            }
          }
        }

        if (!current) {
          if (this.debug) {
            console.error(`Bulk operation ${index + 1} not found: ${operationId}`);
          }
          continue;
        }

        // Update progress from objectCount
        const currentCount = current.objectCount ? parseInt(current.objectCount, 10) : 0;

        if (this.debug) {
          console.log(`Bulk operation ${index + 1}: status=${current.status}, objectCount=${currentCount}, id=${operationId}`);
        }

        if (current.status === "COMPLETED") {
          created = currentCount;
          completed = true;
          progressCounts.set(operationId, created);

          // Calculate total across all operations
          const totalCreated = Array.from(progressCounts.values()).reduce((sum, count) => sum + count, 0);

          // Only record if total changed
          if (totalCreated !== lastRecordedTotal) {
            this.metrics.recordBulk(totalCreated);
            lastRecordedTotal = totalCreated;
          }
          sharedState.bulkCreated = totalCreated;
        } else if (current.status === "FAILED" || current.status === "CANCELED") {
          errors = chunkSize;
          completed = true;
          totalErrors += errors;
          sharedState.bulkStatus = "failed";
        } else {
          // Still running - update progress count
          progressCounts.set(operationId, currentCount);

          // Calculate total across all operations
          const totalCreated = Array.from(progressCounts.values()).reduce((sum, count) => sum + count, 0);

          // Only record if total changed
          if (totalCreated !== lastRecordedTotal) {
            this.metrics.recordBulk(totalCreated);
            lastRecordedTotal = totalCreated;
          }
          sharedState.bulkCreated = totalCreated;
        }
      }

      return { created, errors };
    });

    const results = await Promise.all(pollingPromises);

    const totalCreated = results.reduce((sum, r) => sum + r.created, 0);
    totalErrors = results.reduce((sum, r) => sum + r.errors, 0);

    sharedState.bulkCreated = totalCreated;
    sharedState.bulkStatus = totalErrors > 0 ? `completed with ${totalErrors} errors` : "completed";
  }

  /**
   * Split array into N chunks
   */
  private splitIntoChunks<T>(array: T[], n: number): T[][] {
    const chunkSize = Math.ceil(array.length / n);
    const chunks: T[][] = [];

    for (let i = 0; i < n; i++) {
      const start = i * chunkSize;
      const end = start + chunkSize;
      const chunk = array.slice(start, end);
      if (chunk.length > 0) {
        chunks.push(chunk);
      }
    }

    return chunks;
  }
}
