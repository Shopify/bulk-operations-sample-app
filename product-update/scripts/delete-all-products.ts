#!/usr/bin/env node
/**
 * Delete All Products Script
 *
 * WARNING: This script deletes ALL products from your Shopify store that have the benchmark tag
 * that is in the data/benchmark-tag.txt file.
 * 
 * If there is no data/benchmark-tag.txt file, then all products in the store will be deleted.
 *
 * Usage:
 *   npm run delete-all -- --shop your-shop.myshopify.com
 *   npm run delete-all -- --shop your-shop.myshopify.com --max-concurrent 5 --bucket-count 25
 */

import { Command } from "commander";
import { ShopifyAuth, FileCredentialStore } from "../lib/auth.js";
import { BulkOperationManager } from "../lib/bulk-operations/index.js";
import { BulkQueueManager } from "../lib/bulk-queue-manager.js";
import { extractProductIds } from "../lib/utils/extract-product-ids.js";
import { unlink } from "node:fs/promises";
import chalk from "chalk";
import ora from "ora";

/**
 * productDelete mutation for bulk operations
 */
const PRODUCT_DELETE_MUTATION = `
mutation productDelete($input: ProductDeleteInput!) {
  productDelete(input: $input) {
    deletedProductId
    userErrors {
      field
      message
    }
  }
}
`;

/**
 * Generate JSONL lines for product deletion
 */
function generateDeleteJSONL(productIds: string[]): string[] {
  const lines: string[] = [];

  for (const id of productIds) {
    // Each line is a JSON object with the deletion input
    lines.push(JSON.stringify({ input: { id } }));
  }

  return lines;
}

async function main(): Promise<void> {
  const program = new Command();

  program
    .name("delete-all-products")
    .description("Delete ALL products from a Shopify store using Bulk Operations (USE ONLY ON DEV STORES!)")
    .requiredOption("--shop <shop>", "Shop domain (e.g., your-shop.myshopify.com)")
    .option("--credentials <path>", "Custom credentials file path")
    .option("--yes", "Skip confirmation prompt", false)
    .option("--max-concurrent <number>", "Max concurrent bulk operations (1-5)", "5")
    .option("--bucket-count <number>", "Bucket count for speed optimization", "25")
    .option("--canary", "Force routing to canary environment", false)
    .option("--debug", "Enable debug logging", false);

  program.parse();

  const options = program.opts<{
    shop: string;
    credentials?: string;
    yes: boolean;
    maxConcurrent: string;
    bucketCount: string;
    canary: boolean;
    debug: boolean;
  }>();

  // Parse numeric options
  const maxConcurrent = parseInt(options.maxConcurrent, 10);
  const bucketCount = parseInt(options.bucketCount, 10);

  // Validate maxConcurrent
  if (isNaN(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 5) {
    console.error(chalk.red("\n❌ Error: --max-concurrent must be between 1 and 5\n"));
    process.exit(1);
  }

  // Validate bucketCount
  if (isNaN(bucketCount) || bucketCount <= 0) {
    console.error(chalk.red("\n❌ Error: --bucket-count must be a positive number\n"));
    process.exit(1);
  }

  console.log(chalk.bold.red("\n⚠️  DELETE ALL PRODUCTS (BULK OPERATIONS)\n"));
  console.log(chalk.gray(`Shop:          ${options.shop}`));
  console.log(chalk.gray(`Concurrency:   ${maxConcurrent} parallel bulk operation${maxConcurrent > 1 ? "s" : ""}`));
  console.log(chalk.gray(`Bucket Count:  ${bucketCount}`));
  if (options.canary) {
    console.log(chalk.yellow(`Environment:   Canary`));
  }
  console.log();

  // Validate credentials
  const credentialStore = new FileCredentialStore(options.credentials);
  const auth = new ShopifyAuth(credentialStore, { debug: options.debug });

  const authSpinner = ora("Validating credentials...").start();
  const validation = await auth.validateCredentials(options.shop);

  if (!validation.valid) {
    authSpinner.fail("Credential validation failed");
    console.error(chalk.red(`\n❌ Error: ${validation.error}\n`));
    process.exit(1);
  }

  authSpinner.succeed("Credentials validated");

  // Load benchmark tag if it exists (to limit deletion to test data only)
  let benchmarkTag: string | undefined;
  const benchmarkTagFile = "data/benchmark-tag.txt";
  try {
    const { readFile } = await import("node:fs/promises");
    benchmarkTag = (await readFile(benchmarkTagFile, "utf-8")).trim();
    console.log(chalk.green(`✓ Found benchmark tag: ${benchmarkTag}`));
    console.log(chalk.gray("  Will only delete products with this tag\n"));
  } catch {
    // No tag file, will delete all products
    console.log(chalk.yellow("⚠️  No benchmark tag found - will delete ALL products in store!\n"));
  }

  // Extract product IDs (all or filtered by tag)
  const bulkOps = new BulkOperationManager(auth, undefined, options.debug, options.canary);

  const extractSpinner = ora(
    benchmarkTag ? "Fetching benchmark product IDs..." : "Fetching all product IDs..."
  ).start();

  const tempFile = "data/temp_all_products_bulk.txt";
  const extractResult = await extractProductIds(auth, bulkOps, {
    shop: options.shop,
    outputFile: tempFile,
    tag: benchmarkTag,
    onProgress: (count) => {
      extractSpinner.text = `Fetching product IDs: ${count} products found`;
    },
  });

  extractSpinner.succeed(`Found ${extractResult.productCount} products to delete`);

  if (extractResult.productCount === 0) {
    console.log(chalk.green("\n✅ No products found. Store is already empty!\n"));

    // Cleanup temp file
    try {
      await unlink(tempFile);
    } catch {
      // Ignore cleanup errors
    }

    process.exit(0);
  }

  // Confirmation
  if (!options.yes) {
    console.log(
      chalk.bold.red(
        `\n⚠️  WARNING: This will permanently delete ${extractResult.productCount} products!`
      )
    );
    console.log(chalk.yellow(`Shop: ${options.shop}`));
    console.log(chalk.gray("\nPress Ctrl+C to cancel, or wait 10 seconds to continue...\n"));
    await new Promise((resolve) => setTimeout(resolve, 10000));
  }

  // Read product IDs from temp file
  const { readFile } = await import("node:fs/promises");
  const productIdsContent = await readFile(tempFile, "utf-8");
  const productIds = productIdsContent.split("\n").filter((line) => line.trim());

  console.log(
    chalk.cyan(
      `\n🚀 Using Bulk Operations API with ${maxConcurrent} concurrent operation${maxConcurrent > 1 ? "s" : ""}...\n`
    )
  );

  // Delete products using bulk operations
  const deleteSpinner = ora("Deleting products...").start();

  try {
    // Start timing at the beginning (includes all data prep + mutations)
    const startTime = Date.now();

    // Generate JSONL lines for deletion
    const jsonlLines = generateDeleteJSONL(productIds);

    if (options.debug) {
      console.log(`\nGenerated ${jsonlLines.length} JSONL lines for deletion`);
    }

    // Initialize queue manager
    const queueManager = new BulkQueueManager(
      bulkOps,
      {
        shop: options.shop,
        maxConcurrent,
        maxFileSizeBytes: 100 * 1024 * 1024, // 100MB
        pollIntervalMs: 2000,
        bucketCount,
      },
      options.debug
    );

    // Chunk the workload
    const chunks = queueManager.chunkWorkload(jsonlLines);

    if (options.debug) {
      console.log(`\nSplit into ${chunks.length} chunks for concurrent processing`);
      chunks.forEach((chunk, i) => {
        console.log(
          `  Chunk ${i + 1}: ${chunk.jsonlLines.length} lines (~${Math.round(chunk.estimatedSizeBytes / 1024)}KB)`
        );
      });
    }

    // Track progress
    let lastUpdateTime = Date.now();
    const updateInterval = 500; // Update spinner every 500ms

    // Process all chunks concurrently
    await queueManager.processChunks(chunks, PRODUCT_DELETE_MUTATION, (totalCompleted) => {
      const now = Date.now();
      if (now - lastUpdateTime >= updateInterval) {
        deleteSpinner.text = `Deleting products: ${totalCompleted}/${extractResult.productCount}`;
        lastUpdateTime = now;
      }
    });

    // Get summary
    const summary = queueManager.getSummary();
    const totalTime = Date.now() - startTime;

    if (summary.failed > 0) {
      deleteSpinner.warn(
        `Deleted ${summary.totalObjectsCreated} products, ${summary.failed} operation${summary.failed > 1 ? "s" : ""} failed`
      );
      console.log(
        chalk.yellow(
          `\n⚠️  ${summary.failed} out of ${summary.totalChunks} bulk operations failed`
        )
      );
    } else {
      deleteSpinner.succeed(
        `Deleted ${summary.totalObjectsCreated} products successfully in ${(totalTime / 1000).toFixed(1)}s!`
      );
    }

    // Show performance stats
    const rate = (summary.totalObjectsCreated / (totalTime / 1000)).toFixed(0);
    console.log(chalk.cyan(`\n📊 Performance:`));
    console.log(chalk.gray(`  Products deleted: ${summary.totalObjectsCreated}`));
    console.log(chalk.gray(`  Total time: ${(totalTime / 1000).toFixed(1)}s`));
    console.log(chalk.gray(`  Rate: ${rate} products/second`));
    console.log(chalk.gray(`  Chunks processed: ${summary.totalChunks}`));
    console.log(chalk.gray(`  Failed operations: ${summary.failed}`));

    // Cleanup temp file
    try {
      await unlink(tempFile);
    } catch (error) {
      // Ignore cleanup errors
    }

    console.log(chalk.bold.green("\n✅ Product deletion completed!\n"));
  } catch (error) {
    deleteSpinner.fail("Delete failed");
    console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));

    if (error instanceof Error && error.stack && options.debug) {
      console.error(chalk.gray(error.stack));
    }

    // Cleanup temp file on error
    try {
      await unlink(tempFile);
    } catch {
      // Ignore cleanup errors
    }

    process.exit(1);
  }
}

// Run main function
main().catch((error) => {
  console.error(
    chalk.red(`\n❌ Unhandled error: ${error instanceof Error ? error.message : String(error)}\n`)
  );
  process.exit(1);
});
