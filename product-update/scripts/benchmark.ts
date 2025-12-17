#!/usr/bin/env node
/**
 * Benchmark: Bulk Operations Performance Demonstration
 *
 * This script demonstrates the performance of Shopify's Bulk Operations API
 * for updating products at scale, compared to a theoretical synchronous API baseline.
 *
 * Updates Applied (configurable via flags):
 * - Tag: Customizable via --tag flag (default: "flash-sale-2025")
 * - Metafield: custom.sale_active = "true" (optional, enabled by default, disable with --no-metafield)
 *
 * Methodology:
 * - All products updated via Bulk Operations (see: runners/bulk-runner.ts)
 * - Synchronous API shown as simulated baseline at 100 units/second for comparison
 * - Bulk Operations uses up to 5 concurrent operations with bucket count optimization
 *
 * For production use cases, see runners/bulk-runner.ts for the recommended
 * bulk operations pattern with full concurrency and chunking.
 */

import { Command } from "commander";
import { ShopifyAuth, FileCredentialStore } from "../lib/auth.js";
import { BulkOperationManager } from "../lib/bulk-operations/index.js";
import { BulkRunner } from "../lib/runners/bulk-runner.js";
import { VariantBulkRunner } from "../lib/runners/variant-bulk-runner.js";
import { extractVariantIds } from "../lib/utils/extract-variant-ids.js";
import { extractProductsWithTags } from "../lib/utils/extract-products-with-tags.js";
import { displayProgress, displayResults, ProgressSpinner, type DisplayMetrics } from "../lib/utils/display.js";
import { saveResults, type BenchmarkMetrics } from "../lib/utils/output.js";
import chalk from "chalk";
import ora from "ora";

/**
 * Main benchmark function
 */
async function main(): Promise<void> {
  const program = new Command();

  program
    .name("benchmark-product-updates")
    .description("Benchmark bulk operations vs synchronous API for product updates")
    .requiredOption("--shop <shop>", "Shop domain (e.g., your-shop.myshopify.com)")
    .option("--products <path>", "Path to product IDs file", "data/product_ids.txt")
    .option("--output <path>", "Output directory for results", "./benchmark-results")
    .option("--credentials <path>", "Custom credentials file path")
    .option("--max-concurrent <number>", "Max concurrent bulk operations (1-5)", "5")
    .option("--bucket-count <number>", "Bucket count for speed optimization", "25")
    .option("--update-variants", "Update variants instead of products (price adjustments)", false)
    .option("--price-increase <number>", "Percentage price increase for variants (default: 10%)", "10")
    .option("--tag <name>", "Tag to add to products (default: flash-sale-2025)", "flash-sale-2025")
    .option("--no-metafield", "Skip adding custom.sale_active metafield (default: metafield is added)", false)
    .option("--canary", "Force routing to canary environment (required for concurrent operations)", false)
    .option("--debug", "Enable debug logging", false);

  program.parse();

  const options = program.opts<{
    shop: string;
    products: string;
    output: string;
    credentials?: string;
    maxConcurrent: string;
    bucketCount?: string;
    updateVariants: boolean;
    priceIncrease: string;
    tag: string;
    metafield: boolean;
    canary: boolean;
    debug: boolean;
  }>();

  // Parse numeric options
  const maxConcurrent = parseInt(options.maxConcurrent, 10);
  const bucketCount = options.bucketCount ? parseInt(options.bucketCount, 10) : undefined;
  const priceIncrease = parseFloat(options.priceIncrease);

  // Validate maxConcurrent
  if (isNaN(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 5) {
    console.error(chalk.red("\n❌ Error: --max-concurrent must be between 1 and 5\n"));
    process.exit(1);
  }

  // Validate bucketCount if provided
  if (options.bucketCount && (isNaN(bucketCount!) || bucketCount! <= 0)) {
    console.error(chalk.red("\n❌ Error: --bucket-count must be a positive number\n"));
    process.exit(1);
  }

  // Validate priceIncrease
  if (options.updateVariants && isNaN(priceIncrease)) {
    console.error(chalk.red("\n❌ Error: --price-increase must be a valid number\n"));
    process.exit(1);
  }

  // // Validate canary requirement for concurrent operations
  // if (maxConcurrent > 1 && !options.canary) {
  //   console.error(
  //     chalk.red("\n❌ Error: Concurrent bulk operations (--max-concurrent > 1) require --canary flag")
  //   );
  //   console.error(
  //     chalk.yellow(
  //       "   Shopify only allows 1 bulk operation at a time in standard environment."
  //     )
  //   );
  //   console.error(
  //     chalk.yellow("   Use --canary to enable concurrent operations (requires canary access)")
  //   );
  //   console.error(chalk.yellow("   Or set --max-concurrent 1 for single operation mode\n"));
  //   process.exit(1);
  // }

  console.log(chalk.bold.cyan("\n⚡ Bulk Operations Performance Benchmark\n"));
  console.log(chalk.gray(`Shop:          ${options.shop}`));

  if (options.updateVariants) {
    console.log(chalk.gray(`Mode:          Variant Updates (Price Adjustments)`));
    console.log(chalk.gray(`Price Change:  +${priceIncrease}% increase`));
  } else {
    console.log(chalk.gray(`Mode:          Product Updates (Tags + Metafields)`));
    const updates: string[] = [];
    updates.push(`Add "${options.tag}" tag`);
    if (options.metafield) {
      updates.push(`custom.sale_active metafield`);
    }
    console.log(chalk.gray(`Updates:       ${updates.join(" + ")}`));
  }

  console.log(chalk.gray(`Concurrency:   ${maxConcurrent} parallel bulk operation${maxConcurrent > 1 ? "s" : ""}`));
  if (options.canary) {
    console.log(chalk.yellow(`Environment:   Canary (concurrent operations enabled)`));
  }
  if (bucketCount) {
    console.log(chalk.gray(`Bucket Count:  ${bucketCount} (speed optimization enabled)`));
  }
  console.log(chalk.gray(`Output:        ${options.output}\n`));

  // Step 1: Initialize authentication
  const credentialStore = new FileCredentialStore(options.credentials);
  const auth = new ShopifyAuth(credentialStore, { debug: options.debug });

  // Step 2: Validate credentials
  const spinner = ora("Validating credentials...").start();
  const validation = await auth.validateCredentials(options.shop);

  if (!validation.valid) {
    spinner.fail("Credential validation failed");
    console.error(`\n❌ Error: ${validation.error}\n`);
    process.exit(1);
  }

  spinner.succeed("Credentials validated");

  // Step 3: Initialize bulk operations manager
  const bulkOps = new BulkOperationManager(auth, undefined, options.debug, options.canary);

  // Step 4: Load data based on mode (products or variants)
  let itemCount = 0;
  let bulkProducts: Awaited<ReturnType<typeof extractProductsWithTags>>["products"] = [];
  let variantData: Awaited<ReturnType<typeof extractVariantIds>>["variants"] = [];

  // Load benchmark tag if it exists (for filtering to test data only)
  let benchmarkTag: string | undefined;
  const benchmarkTagFile = "data/benchmark-tag.txt";
  try {
    const { readFile } = await import("node:fs/promises");
    benchmarkTag = (await readFile(benchmarkTagFile, "utf-8")).trim();
    console.log(chalk.gray(`Using benchmark tag: ${benchmarkTag}`));
  } catch {
    // No tag file, will process all products/variants
    console.log(chalk.yellow("⚠️  No benchmark tag found - will process ALL products/variants in store"));
  }

  if (options.updateVariants) {
    // Extract all variants from the store
    spinner.start("Extracting variant IDs from store...");
    const variantResult = await extractVariantIds(auth, bulkOps, {
      shop: options.shop,
      tag: benchmarkTag,
      onProgress: (count) => {
        spinner.text = `Extracting variants: ${count} found`;
      }
    });
    variantData = variantResult.variants;
    itemCount = variantResult.variantCount;
    spinner.succeed(`Extracted ${itemCount} variants for bulk operations`);
  } else {
    spinner.start("Extracting products with tags from store...");
    const extractResult = await extractProductsWithTags(auth, bulkOps, {
      shop: options.shop,
      tag: benchmarkTag,
      onProgress: (count) => {
        spinner.text = `Extracting products: ${count} found`;
      }
    });
    bulkProducts = extractResult.products;
    itemCount = extractResult.productCount;
    spinner.succeed(`Extracted ${itemCount} products for bulk operations`);
  }

  // Step 5: Initialize runners and define updates
  let bulkRunner: BulkRunner | null = null;
  let variantRunner: VariantBulkRunner | null = null;
  let productUpdates: any = null;
  let variantUpdates: any = null;

  if (options.updateVariants) {
    // Initialize variant runner
    variantRunner = new VariantBulkRunner(bulkOps, {
      maxConcurrent,
      bucketCount,
      debug: options.debug,
    });

    // Define variant price updates
    variantUpdates = {
      priceAdjustment: {
        type: "percentage" as const,
        value: priceIncrease,
      },
    };
  } else {
    // Initialize product runner
    bulkRunner = new BulkRunner(bulkOps, {
      maxConcurrent,
      bucketCount,
      debug: options.debug,
    });

    // Define product updates based on command-line flags
    productUpdates = {
      tags: [options.tag],
      ...(options.metafield && {
        metafields: [
          {
            namespace: "custom",
            key: "sale_active",
            value: "true",
            type: "single_line_text_field",
          },
        ],
      }),
    };
  }

  // Step 6: Initialize metrics tracking
  const bulkMetrics: BenchmarkMetrics = {
    method: "bulk",
    startTime: 0,
    productsUpdated: 0,
    totalProducts: itemCount,
    errors: 0,
    throttles: 0,
    timeline: [],
    rateLimitCosts: [],
  };

  // Sync metrics will be simulated at 100 units/second for comparison
  const syncMetrics: BenchmarkMetrics = {
    method: "sync",
    startTime: 0,
    productsUpdated: 0,
    totalProducts: itemCount, // Same count for fair comparison
    errors: 0,
    throttles: 0,
    timeline: [],
    rateLimitCosts: [],
  };

  // Step 6: Setup progress display
  console.log(chalk.bold.yellow("\n🏁 Starting bulk operations benchmark...\n"));

  const displayMetrics: { bulk: DisplayMetrics; sync: DisplayMetrics } = {
    bulk: {
      method: "bulk",
      productsUpdated: 0,
      totalProducts: itemCount,
      errors: 0,
      throttles: 0,
      startTime: Date.now(),
    },
    sync: {
      method: "sync",
      productsUpdated: 0,
      totalProducts: itemCount, // Same count for fair comparison
      errors: 0,
      throttles: 0,
      startTime: Date.now(),
    },
  };

  const progressSpinner = new ProgressSpinner();
  progressSpinner.start(() => displayProgress(displayMetrics.bulk, displayMetrics.sync));

  try {
    // Step 7: Run bulk operations with simulated sync baseline for comparison
    const SYNC_RATE_PER_SECOND = 100; // Simulated synchronous API rate

    // Start both timers
    bulkMetrics.startTime = Date.now();
    displayMetrics.bulk.startTime = bulkMetrics.startTime;
    syncMetrics.startTime = Date.now();
    displayMetrics.sync.startTime = syncMetrics.startTime;

    // Setup simulated sync progress (100 units/second)
    const SYNC_COST_PER_PRODUCT = 10; // Rate limit points per product update
    const syncSimulationInterval = setInterval(() => {
      const elapsedSeconds = (Date.now() - syncMetrics.startTime) / 1000;
      const simulatedProgress = Math.min(
        Math.floor(elapsedSeconds * SYNC_RATE_PER_SECOND),
        syncMetrics.totalProducts
      );

      syncMetrics.productsUpdated = simulatedProgress;
      displayMetrics.sync.productsUpdated = simulatedProgress;

      // Add to timeline for chart generation
      syncMetrics.timeline.push({
        timestamp: Date.now(),
        productsUpdated: simulatedProgress,
      });

      // Track rate limit costs (10 points per product)
      syncMetrics.rateLimitCosts?.push({
        timestamp: Date.now(),
        cumulativeCost: simulatedProgress * SYNC_COST_PER_PRODUCT,
      });

      // Mark sync as complete when it reaches total
      if (simulatedProgress >= syncMetrics.totalProducts && !syncMetrics.endTime) {
        syncMetrics.endTime = Date.now();
        displayMetrics.sync.endTime = syncMetrics.endTime;
      }
    }, 100); // Update every 100ms for smooth progress

    // Track bulk operation rate limit costs
    // Estimated costs: ~10 points for starting operation + ~3 points per poll
    const BULK_START_COST = 10;
    const BULK_POLL_COST = 3;
    let bulkCumulativeCost = BULK_START_COST; // Initial start cost
    let bulkPollCount = 0;

    // Add initial cost data point
    bulkMetrics.rateLimitCosts?.push({
      timestamp: Date.now(),
      cumulativeCost: bulkCumulativeCost,
    });

    // Run bulk operations (either product or variant updates)
    let result: { success: boolean; productsUpdated?: number; variantsUpdated?: number };

    if (options.updateVariants && variantRunner) {
      // Run variant updates
      result = await variantRunner.updateVariants(
        options.shop,
        variantData,
        variantUpdates,
        (progress) => {
          bulkMetrics.productsUpdated = progress.variantsUpdated;
          bulkMetrics.timeline.push({
            timestamp: progress.timestamp,
            productsUpdated: progress.variantsUpdated,
          });
          displayMetrics.bulk.productsUpdated = progress.variantsUpdated;

          // Track polling costs (estimate ~3 points per poll)
          bulkPollCount++;
          bulkCumulativeCost = BULK_START_COST + (bulkPollCount * BULK_POLL_COST);
          bulkMetrics.rateLimitCosts?.push({
            timestamp: progress.timestamp,
            cumulativeCost: bulkCumulativeCost,
          });
        }
      );

      // Map variant result to standard format
      if (result.success && result.variantsUpdated !== undefined) {
        result.productsUpdated = result.variantsUpdated;
      }
    } else if (bulkRunner) {
      // Run product updates
      result = await bulkRunner.updateProducts(
        options.shop,
        bulkProducts,
        productUpdates,
        (progress) => {
          bulkMetrics.productsUpdated = progress.productsUpdated;
          bulkMetrics.timeline.push({
            timestamp: progress.timestamp,
            productsUpdated: progress.productsUpdated,
          });
          displayMetrics.bulk.productsUpdated = progress.productsUpdated;

          // Track polling costs (estimate ~3 points per poll)
          bulkPollCount++;
          bulkCumulativeCost = BULK_START_COST + (bulkPollCount * BULK_POLL_COST);
          bulkMetrics.rateLimitCosts?.push({
            timestamp: progress.timestamp,
            cumulativeCost: bulkCumulativeCost,
          });
        }
      );
    } else {
      throw new Error("No runner initialized");
    }

    // Finalize bulk metrics
    bulkMetrics.endTime = Date.now();
    bulkMetrics.productsUpdated = result.productsUpdated || 0;
    bulkMetrics.errors = result.success ? 0 : 1;
    displayMetrics.bulk.endTime = bulkMetrics.endTime;
    displayMetrics.bulk.productsUpdated = result.productsUpdated || 0;

    // Project sync completion time (no need to wait in real-time)
    // The sync baseline is a straight line at constant rate, so we can extrapolate
    const finalProductCount = bulkMetrics.productsUpdated;

    // Calculate total time sync would take at constant rate
    const totalSyncTime = (finalProductCount / SYNC_RATE_PER_SECOND) * 1000;
    syncMetrics.endTime = syncMetrics.startTime + totalSyncTime;
    syncMetrics.productsUpdated = finalProductCount;
    displayMetrics.sync.endTime = syncMetrics.endTime;
    displayMetrics.sync.productsUpdated = finalProductCount;

    // Add final timeline point for charting
    syncMetrics.timeline.push({
      timestamp: syncMetrics.endTime,
      productsUpdated: finalProductCount,
    });
    syncMetrics.rateLimitCosts?.push({
      timestamp: syncMetrics.endTime,
      cumulativeCost: finalProductCount * SYNC_COST_PER_PRODUCT,
    });

    // Stop original sync simulation
    clearInterval(syncSimulationInterval);

    // Ensure sync metrics are finalized
    if (!syncMetrics.endTime) {
      syncMetrics.endTime = Date.now();
      displayMetrics.sync.endTime = syncMetrics.endTime;
    }

    progressSpinner.succeed(chalk.green("✅ Benchmark complete!"));

    // Step 8: Display final results
    displayResults(displayMetrics.bulk, displayMetrics.sync);

    // Step 9: Save outputs
    await saveResults(options.output, bulkMetrics, syncMetrics);

    console.log(chalk.bold.green("✅ Benchmark completed successfully!\n"));
  } catch (error) {
    progressSpinner.fail(chalk.red("❌ Benchmark failed"));
    console.error(error);
    process.exit(1);
  }
}

// Run main function
main().catch((error) => {
  console.error(chalk.red("\n❌ Unhandled error:"), error);
  process.exit(1);
});
