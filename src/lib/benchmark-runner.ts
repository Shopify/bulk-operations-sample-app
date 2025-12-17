/**
 * Benchmark runner coordinating sync and bulk API tests
 */

import type { ShopifyAuth } from "./auth.js";
import type { BulkOperationManager } from "./bulk-operations.js";
import type { MetricsCollector, BenchmarkResults } from "./metrics-collector.js";
import { RateLimiter } from "./rate-limiter.js";
import { ProductWorkload } from "../workloads/product-workload.js";
import { MetafieldWorkload } from "../workloads/metafield-workload.js";
import { BulkQueueManager, type BulkQueueConfig } from "./bulk-queue-manager.js";
import chalk from "chalk";
import ora from "ora";

export interface BenchmarkConfig {
  shop: string;
  workload: string;
  mutation: string;
  resourceCount: number;
  enableSync: boolean;
  enableBulk: boolean;
  bucketCount?: number;
}

interface SharedBenchmarkState {
  bulkCreated: number;
  bulkTotal: number;
  bulkStatus: string;
  bulkOperations: Map<string, { chunkIndex: number; status: string; objectCount: number }>;
  syncCreated: number;
  syncTotal: number;
  syncConcurrency: number;
  syncThrottles: number;
  syncRateLimitUtilization: number;
  mode: "bulk" | "sync"; // Track which phase we're in
  startTime: number; // Track elapsed time for current phase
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
    const { shop, workload, mutation, resourceCount, enableSync, enableBulk, bucketCount } = config;

    // Create workload generator (creates test product if needed, outside benchmark timing)
    const workloadGen = await this.createWorkload(workload, mutation, resourceCount, shop);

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
      bulkOperations: new Map<string, { chunkIndex: number; status: string; objectCount: number }>(),
      syncCreated: 0,
      syncTotal: resourceCount,
      syncConcurrency: 120,
      syncThrottles: 0,
      syncRateLimitUtilization: 100,
      mode: "bulk" as "bulk" | "sync",
      startTime: Date.now()
    };

    // Shared spinner for both methods
    const spinner = ora("Initializing...");

    // Format elapsed time
    const formatElapsed = (startTime: number): string => {
      const elapsedMs = Date.now() - startTime;
      const seconds = Math.floor(elapsedMs / 1000);
      const minutes = Math.floor(seconds / 60);
      const hours = Math.floor(minutes / 60);

      if (hours > 0) {
        return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
      } else if (minutes > 0) {
        return `${minutes}m ${seconds % 60}s`;
      } else {
        return `${seconds}s`;
      }
    };

    // Spinner update function
    const updateSpinner = () => {
      const elapsed = formatElapsed(sharedState.startTime);

      if (sharedState.mode === "bulk") {
        // Show up to 5 running operations, then summarize completed/failed
        const ops = Array.from(sharedState.bulkOperations.values()).sort((a, b) => a.chunkIndex - b.chunkIndex);

        const running = ops.filter(op => op.status === "running");
        const completed = ops.filter(op => op.status === "completed");
        const failed = ops.filter(op => op.status === "failed");

        // Show the 5 running operations
        const runningSlots = running.slice(0, 5).map(op => {
          return `⋯ Chunk ${op.chunkIndex + 1}: ${op.objectCount}`;
        });

        // Add summary of completed/failed
        const summary = [];
        if (completed.length > 0) {
          const completedChunks = completed.map(op => op.chunkIndex + 1);
          const rangeStr = completedChunks.length === 1
            ? `Chunk ${completedChunks[0]}`
            : `Chunks ${Math.min(...completedChunks)}-${Math.max(...completedChunks)}`;
          summary.push(`✓ ${rangeStr}: ${completed.reduce((sum, op) => sum + op.objectCount, 0)}`);
        }
        if (failed.length > 0) {
          summary.push(`✗ ${failed.length} failed`);
        }

        const total = `Total: ${sharedState.bulkCreated}/${sharedState.bulkTotal}`;
        const parts = [...runningSlots, ...summary, total, `[${elapsed}]`].filter(s => s);
        spinner.text = parts.join(" | ");
      } else {
        // Show sync progress
        spinner.text = `Sync: ${sharedState.syncCreated}/${sharedState.syncTotal} (concurrency: ${sharedState.syncConcurrency}, throttles: ${sharedState.syncThrottles}, rate limit: ${sharedState.syncRateLimitUtilization.toFixed(1)}%) | [${elapsed}]`;
      }
    };

    // Start spinner update loop (will be started after bulk operations are enqueued)
    let updateInterval: NodeJS.Timeout | undefined;

    try {
      // If both enabled, run bulk first (completely), then sync
      if (enableBulk && enableSync) {
        // Run bulk operations first (spinner starts after enqueue)
        await this.runBulkOperations(shop, workloadGen, mutation, sharedState, bucketCount, () => {
          spinner.start();
          updateInterval = setInterval(updateSpinner, 250);
        });

        // Bulk complete, now run sync
        if (updateInterval) clearInterval(updateInterval);
        spinner.succeed(chalk.green("✅ Bulk operations complete"));
        console.log(chalk.cyan("\n🔄 Starting synchronous API benchmark...\n"));

        // Switch to sync mode and reset timer
        sharedState.mode = "sync";
        sharedState.startTime = Date.now();
        spinner.start();
        updateInterval = setInterval(updateSpinner, 250);
        await this.runSyncBenchmark(shop, workloadGen, mutation, sharedState);
      } else if (enableBulk) {
        // Only bulk (spinner starts after enqueue)
        await this.runBulkOperations(shop, workloadGen, mutation, sharedState, bucketCount, () => {
          spinner.start();
          updateInterval = setInterval(updateSpinner, 250);
        });
      } else if (enableSync) {
        // Only sync
        sharedState.mode = "sync";
        spinner.start();
        updateInterval = setInterval(updateSpinner, 250);
        await this.runSyncBenchmark(shop, workloadGen, mutation, sharedState);
      }

      if (updateInterval) clearInterval(updateInterval);
      spinner.succeed(chalk.green("✅ Benchmark complete"));

      // Save and return results
      return await this.metrics.save();
    } catch (error) {
      if (updateInterval) clearInterval(updateInterval);
      spinner.fail(chalk.red("❌ Benchmark failed"));
      throw error;
    }
  }

  /**
   * Create a test product for metafield benchmarking
   * This runs outside the benchmark timer
   */
  private async createTestProduct(shop: string): Promise<string> {
    const spinner = ora("Creating test product for metafield benchmark...").start();

    try {
      const client = await this.auth.getGraphQLClient(shop);

      const mutation = `
        mutation productCreate($input: ProductInput!) {
          productCreate(input: $input) {
            product {
              id
            }
            userErrors {
              field
              message
            }
          }
        }
      `;

      const result = await client.mutate<{
        productCreate: {
          product: { id: string } | null;
          userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
        };
      }>(mutation, {
        input: {
          title: `Metafield Benchmark Test Product ${Date.now()}`,
          descriptionHtml: "<p>Test product for metafield benchmark</p>",
          vendor: "Benchmark Suite",
          productType: "Test",
          status: "ACTIVE",
        },
      });

      if (result.productCreate.userErrors.length > 0) {
        const errors = result.productCreate.userErrors.map(e => e.message).join(", ");
        throw new Error(`Failed to create test product: ${errors}`);
      }

      if (!result.productCreate.product?.id) {
        throw new Error("Product creation succeeded but no ID returned");
      }

      const productId = result.productCreate.product.id;
      spinner.succeed(chalk.green(`Test product created: ${productId}`));

      return productId;
    } catch (error) {
      spinner.fail(chalk.red("Failed to create test product"));
      throw error;
    }
  }

  /**
   * Create workload generator based on type
   */
  private async createWorkload(
    type: string,
    mutation: string,
    count: number,
    shop: string
  ): Promise<ProductWorkload | MetafieldWorkload> {
    if (type === "products" && mutation === "productCreate") {
      return new ProductWorkload(count);
    }

    if (mutation === "metafieldsSet") {
      // Create a test product first (outside benchmark timing)
      const productId = await this.createTestProduct(shop);
      return new MetafieldWorkload(count, productId);
    }

    throw new Error(`Unknown workload/mutation combination: ${type}/${mutation}`);
  }

  /**
   * Run synchronous API benchmark with adaptive concurrency
   */
  private async runSyncBenchmark(
    shop: string,
    workload: ProductWorkload | MetafieldWorkload,
    mutation: string,
    sharedState: SharedBenchmarkState
  ): Promise<void> {
    this.metrics.startSync();

    const client = await this.auth.getGraphQLClient(shop);
    const rateLimiter = new RateLimiter();

    let created = 0;
    let errors = 0;

    // Determine mutation string and response field based on mutation type
    let mutationString: string;
    let responseField: string;

    if (mutation === "productCreate") {
      mutationString = `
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
      responseField = "productCreate";
    } else if (mutation === "metafieldsSet") {
      mutationString = `
        mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields {
              id
              namespace
              key
            }
            userErrors {
              field
              message
            }
          }
        }
      `;
      responseField = "metafieldsSet";
    } else {
      throw new Error(`Unknown mutation type: ${mutation}`);
    }

    try {
      // Create operation queue
      const operations: Array<() => Promise<void>> = [];

      for (const item of workload.generateSync()) {
        operations.push(async () => {
          let retryCount = 0;
          let success = false;

          while (!success) {
            // Wait for rate limit availability (mutations are typically 10-15 cost)
            await rateLimiter.wait(1); // Use minimal estimate to maximize throughput

            try {
              // Build variables based on mutation type
              const variables = mutation === "metafieldsSet"
                ? { metafields: (item as any).metafields }
                : { input: item };

              const result = await client.mutate<any>(mutationString, variables);

              // Update rate limiter with actual costs from response
              if (result.extensions?.cost?.throttleStatus) {
                rateLimiter.updateFromResponse(result.extensions.cost.throttleStatus);
              }

              // Check for top-level GraphQL errors first
              if (result.errors && result.errors.length > 0) {
                // For metafieldsSet, count all intended metafields as errors
                if (mutation === "metafieldsSet") {
                  const metafieldCount = (item as any).metafields?.length || 1;
                  errors += metafieldCount;
                } else {
                  errors++;
                }
                this.metrics.recordSyncError();
                if (this.debug) {
                  console.error("Sync API top-level errors:", result.errors);
                }
              } else {
                // Check success based on mutation type
                const mutationResult = result[responseField];
                if (!mutationResult) {
                  // For metafieldsSet, count all intended metafields as errors
                  if (mutation === "metafieldsSet") {
                    const metafieldCount = (item as any).metafields?.length || 1;
                    errors += metafieldCount;
                  } else {
                    errors++;
                  }
                  this.metrics.recordSyncError();
                  if (this.debug) {
                    console.error("Sync API error: No mutation result returned");
                  }
                } else {
                  const hasUserErrors = mutationResult.userErrors && mutationResult.userErrors.length > 0;

                  // Verify actual data was created with IDs
                  let hasData = false;
                  let actualCreatedCount = 0;

                  if (mutation === "metafieldsSet") {
                    if (mutationResult.metafields && mutationResult.metafields.length > 0) {
                      // Verify each metafield has an ID (confirms creation)
                      actualCreatedCount = mutationResult.metafields.filter((mf: any) => mf && mf.id).length;
                      hasData = actualCreatedCount > 0;

                      if (this.debug && actualCreatedCount > 0) {
                        console.log(`✓ Created ${actualCreatedCount} metafields: ${mutationResult.metafields.map((mf: any) => mf.id).join(', ')}`);
                      }
                    }
                  } else {
                    hasData = mutationResult.product !== null && mutationResult.product.id;
                    actualCreatedCount = hasData ? 1 : 0;
                  }

                  if (!hasUserErrors && hasData) {
                    // For metafieldsSet, count actual metafields created (with IDs)
                    created += actualCreatedCount;
                  } else {
                    // For metafieldsSet errors, count the number of metafields that failed
                    // (the operation was for multiple metafields)
                    if (mutation === "metafieldsSet") {
                      // Count the intended metafields in this operation from the input
                      const metafieldCount = (item as any).metafields?.length || 1;
                      errors += metafieldCount;
                      this.metrics.recordSyncError();
                    } else {
                      errors++;
                      this.metrics.recordSyncError();
                    }

                    if (this.debug) {
                      console.error("Sync API user errors:", mutationResult.userErrors);
                    }
                  }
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
                // For metafieldsSet, count all intended metafields as errors
                if (mutation === "metafieldsSet") {
                  const metafieldCount = (item as any).metafields?.length || 1;
                  errors += metafieldCount;
                } else {
                  errors++;
                }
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
    let concurrency = 120; // Start aggressive to consume burst capacity
    const MIN_CONCURRENCY = 10;
    const MAX_CONCURRENCY = 500; // Allow very high concurrency

    const executing: Promise<void>[] = [];
    let operationIndex = 0;
    let completedCount = 0;
    let lastAdjustment = Date.now();
    let lastIncrease = Date.now(); // Initialize to start time so first increase happens after 30s
    const ADJUSTMENT_INTERVAL = 250; // Check very frequently (every 250ms)
    const INCREASE_COOLDOWN = 30000; // Wait 30 seconds after increase before increasing again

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
      sharedState.syncRateLimitUtilization = rateLimiter.getUtilizationPercent();

      if (signal === "increase" && concurrency < MAX_CONCURRENCY) {
        // Don't increase if rate limit is in the sweet spot (0-5%)
        const utilization = sharedState.syncRateLimitUtilization;
        if (utilization >= 0 && utilization <= 5) {
          return; // Already at optimal concurrency
        }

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
        // Reset cooldown timer after decrease so we can increase again sooner
        lastIncrease = now;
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

  /**
   * Run bulk operations with automatic chunking and queue management
   */
  private async runBulkOperations(
    shop: string,
    workload: ProductWorkload | MetafieldWorkload,
    mutation: string,
    sharedState: SharedBenchmarkState,
    bucketCount?: number,
    onEnqueueComplete?: () => void
  ): Promise<void> {
    sharedState.bulkStatus = "preparing";

    // Generate JSONL for bulk mutation
    const jsonlLines = workload.generateBulk();

    // Calculate total input size
    const inputSizeBytes = jsonlLines.reduce(
      (sum, line) => sum + Buffer.byteLength(line, "utf8") + 1,
      0
    );

    this.metrics.startBulk(inputSizeBytes);

    // Create queue manager with 100MB file size limit and 5 concurrent operations
    const config: BulkQueueConfig = {
      shop,
      maxConcurrent: 5,
      maxFileSizeBytes: 100 * 1024 * 1024, // 100 MB
      pollIntervalMs: 5000, // Check for free slots every 5 seconds
      mutation, // Pass mutation type for accurate resource counting
    };

    // Add bucket count if provided
    if (bucketCount !== undefined) {
      config.bucketCount = bucketCount;
    }

    const queueManager = new BulkQueueManager(
      this.bulkOps,
      config,
      this.metrics,
      sharedState,
      this.debug
    );

    // Chunk the workload based on file size
    const chunks = queueManager.chunkWorkload(jsonlLines);

    console.log(
      `\nSplit workload into ${chunks.length} chunks (max 100MB each, 5 concurrent)`
    );
    for (const chunk of chunks) {
      console.log(
        `  Chunk ${chunk.index + 1}: ${chunk.jsonlLines.length} items, ${(chunk.estimatedSizeBytes / (1024 * 1024)).toFixed(2)} MB`
      );
    }

    sharedState.bulkStatus = "running";

    // Determine mutation string based on mutation type
    let mutationString: string;

    if (mutation === "productCreate") {
      mutationString = `
        mutation productCreate($input: ProductInput!) {
          productCreate(input: $input) {
            product { id }
            userErrors { message }
          }
        }
      `;
    } else if (mutation === "metafieldsSet") {
      mutationString = `
        mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields { id }
            userErrors { message }
          }
        }
      `;
    } else {
      throw new Error(`Unknown mutation type: ${mutation}`);
    }

    const operations = await queueManager.processChunks(chunks, mutationString, onEnqueueComplete);

    // Collect operation IDs for reporting
    const operationIds = operations.map(op => op.operationId);
    this.metrics.setBulkOperationIds(operationIds);

    // Check for failures
    const summary = queueManager.getSummary();
    if (summary.failed > 0) {
      const failedOps = operations.filter((op) => op.status === "failed");
      console.error(
        chalk.red(
          `\n⚠️  ${summary.failed} of ${summary.totalChunks} bulk operations failed:`
        )
      );
      for (const op of failedOps) {
        console.error(
          chalk.red(`  Chunk ${op.chunkIndex + 1}: ${op.error || "Unknown error"}`)
        );
      }
    }

    if (this.debug) {
      console.log(`\n✅ Bulk operations complete: ${summary.totalObjectsCreated} items created`);
    }

    sharedState.bulkStatus = "completed";
  }

  /**
   * Run concurrency benchmark: 5 concurrent vs 1 single bulk operation
   */
  async runConcurrencyBenchmark(config: {
    shop: string;
    workload: string;
    mutation: string;
    resourceCount: number;
    bucketCount?: number;
  }): Promise<{
    concurrent5: { totalTimeMs: number; resourcesCreated: number; errors: number; operationIds?: string[] };
    single: { totalTimeMs: number; resourcesCreated: number; errors: number; operationIds?: string[] };
  }> {
    const { shop, workload, mutation, resourceCount, bucketCount } = config;

    console.log(chalk.bold.cyan("\n⚡ Bulk Operations Concurrency Benchmark\n"));
    console.log(chalk.gray(`Shop:        ${shop}`));
    console.log(chalk.gray(`Workload:    ${workload}`));
    console.log(chalk.gray(`Count:       ${resourceCount} resources per test`));
    console.log(chalk.gray(`Testing:     5 concurrent operations vs 1 single operation\n`));

    // Cancel any running bulk operations first
    console.log(chalk.blue("🔍 Checking for running bulk operations..."));
    const canceled = await this.bulkOps.cancelAllRunningOperations(shop);
    if (canceled > 0) {
      console.log(chalk.yellow(`⚠️  Canceled ${canceled} running bulk operation(s)`));
      console.log(chalk.blue("⏳ Waiting for cancellations to complete..."));

      let stillRunning = true;
      let attempts = 0;
      const maxAttempts = 30;

      while (stillRunning && attempts < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const running = await this.bulkOps.getRunningBulkOperations(shop);
        stillRunning = running.length > 0;
        attempts++;
      }

      if (stillRunning) {
        console.log(chalk.red(`⚠️  Warning: Some operations still running after ${maxAttempts}s, proceeding anyway\n`));
      } else {
        console.log(chalk.green(`✓ All operations canceled\n`));
      }
    } else {
      console.log(chalk.green("✓ No running bulk operations found\n"));
    }

    // Run 5 concurrent operations first
    console.log(chalk.bold.yellow("🏁 Test 1: 5 Concurrent Bulk Operations\n"));
    const concurrent5Result = await this.runBulkWithConcurrency(
      shop,
      workload,
      mutation,
      resourceCount,
      5,
      bucketCount
    );

    console.log(chalk.bold.yellow("\n🏁 Test 2: 1 Single Bulk Operation\n"));
    const singleResult = await this.runBulkWithConcurrency(
      shop,
      workload,
      mutation,
      resourceCount,
      1,
      bucketCount
    );

    return {
      concurrent5: concurrent5Result,
      single: singleResult,
    };
  }

  /**
   * Run bulk operations with specified concurrency level
   */
  private async runBulkWithConcurrency(
    shop: string,
    workloadType: string,
    mutation: string,
    resourceCount: number,
    maxConcurrent: number,
    bucketCount?: number
  ): Promise<{ totalTimeMs: number; resourcesCreated: number; errors: number; operationIds?: string[] }> {
    const workload = await this.createWorkload(workloadType, mutation, resourceCount, shop);
    const jsonlLines = workload.generateBulk();

    const inputSizeBytes = jsonlLines.reduce(
      (sum, line) => sum + Buffer.byteLength(line, "utf8") + 1,
      0
    );

    const config: BulkQueueConfig = {
      shop,
      maxConcurrent,
      maxFileSizeBytes: 100 * 1024 * 1024,
      pollIntervalMs: 5000,
      mutation, // Pass mutation type for accurate resource counting
    };

    if (bucketCount !== undefined) {
      config.bucketCount = bucketCount;
    }

    const sharedState = {
      bulkCreated: 0,
      bulkTotal: resourceCount,
      bulkStatus: "running",
      bulkOperations: new Map<string, { chunkIndex: number; status: string; objectCount: number }>(),
      syncCreated: 0,
      syncTotal: 0,
      syncConcurrency: 0,
      syncThrottles: 0,
      syncRateLimitUtilization: 0,
      mode: "bulk" as "bulk" | "sync",
      startTime: Date.now()
    };

    const queueManager = new BulkQueueManager(
      this.bulkOps,
      config,
      undefined, // No metrics collector for this test
      sharedState,
      this.debug
    );

    const chunks = queueManager.chunkWorkload(jsonlLines);

    console.log(
      `Split into ${chunks.length} chunks (${(inputSizeBytes / (1024 * 1024)).toFixed(2)} MB total, max ${maxConcurrent} concurrent)`
    );

    const spinner = ora("Starting bulk operations...");
    const updateSpinner = () => {
      const elapsed = Date.now() - sharedState.startTime;
      const elapsedSec = Math.floor(elapsed / 1000);
      const ops = Array.from(sharedState.bulkOperations.values());
      const running = ops.filter(op => op.status === "running").length;
      const completed = ops.filter(op => op.status === "completed").length;

      spinner.text = `Running: ${running}/${maxConcurrent} | Completed: ${completed}/${chunks.length} | Created: ${sharedState.bulkCreated}/${resourceCount} | [${elapsedSec}s]`;
    };

    let updateInterval: NodeJS.Timeout | undefined;
    const startTime = Date.now();

    // Determine mutation string based on mutation type
    let mutationString: string;

    if (mutation === "productCreate") {
      mutationString = `
        mutation productCreate($input: ProductInput!) {
          productCreate(input: $input) {
            product { id }
            userErrors { message }
          }
        }
      `;
    } else if (mutation === "metafieldsSet") {
      mutationString = `
        mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields { id }
            userErrors { message }
          }
        }
      `;
    } else {
      throw new Error(`Unknown mutation type: ${mutation}`);
    }

    try {
      const operations = await queueManager.processChunks(chunks, mutationString, () => {
        // Start spinner after all operations are enqueued
        spinner.start();
        updateInterval = setInterval(updateSpinner, 250);
      });
      if (updateInterval) {
        clearInterval(updateInterval);
      }

      const totalTimeMs = Date.now() - startTime;
      const summary = queueManager.getSummary();

      spinner.succeed(
        chalk.green(
          `✅ Complete: ${summary.totalObjectsCreated} resources in ${(totalTimeMs / 1000).toFixed(1)}s (${(summary.totalObjectsCreated / (totalTimeMs / 1000)).toFixed(2)}/sec)`
        )
      );

      // Collect operation IDs
      const operationIds = operations.map(op => op.operationId);

      return {
        totalTimeMs,
        resourcesCreated: summary.totalObjectsCreated,
        errors: summary.failed,
        operationIds,
      };
    } catch (error) {
      if (updateInterval) {
        clearInterval(updateInterval);
      }
      spinner.fail(chalk.red("❌ Bulk operations failed"));
      throw error;
    }
  }

}
