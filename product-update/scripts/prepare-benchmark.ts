#!/usr/bin/env node
/**
 * Benchmark Preparation Script
 *
 * Prepares a Shopify store for benchmarking by:
 * 1. Generating synthetic product dataset
 * 2. Uploading products to store using bulk operations
 * 3. Extracting product IDs and saving to file
 * 4. Creating variants for each product (9 variants per product)
 *
 * This creates a reproducible benchmark environment for testing bulk operations.
 *
 */

import { Command } from "commander";
import { unlink, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { generateProductsToFile } from "../lib/generators/generate-products.js";
import { ShopifyAuth, FileCredentialStore } from "../lib/auth.js";
import { BulkOperationManager } from "../lib/bulk-operations/index.js";
import { BulkQueueManager } from "../lib/bulk-queue-manager.js";
import { extractProductIds } from "../lib/utils/extract-product-ids.js";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import chalk from "chalk";
import ora from "ora";

interface ProductInput {
  input: {
    id?: string;
    title: string;
    descriptionHtml?: string;
    productType?: string;
    vendor?: string;
    tags?: string[];
    metafields?: Array<{
      namespace: string;
      key: string;
      value: string;
      type: string;
    }>;
    productOptions?: Array<{
      name: string;
      values: Array<{ name: string }>;
    }>;
    [key: string]: unknown;
  };
}

const PRODUCT_CREATE_MUTATION = `
mutation call($input: ProductInput!) {
  productCreate(input: $input) {
    product {
      id
      title
      handle
    }
    userErrors {
      field
      message
    }
  }
}
`;

/**
 * Stream and clean JSONL file, removing fields that productCreate doesn't accept
 */
async function* streamCleanedProducts(
  filePath: string
): AsyncIterable<{ input: Record<string, unknown> }> {
  const fileStream = createReadStream(filePath);
  const rl = createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  let lineNumber = 0;

  for await (const line of rl) {
    lineNumber++;
    const trimmed = line.trim();

    if (!trimmed) {
      continue;
    }

    try {
      const parsed = JSON.parse(trimmed) as ProductInput;

      const { id: _productId, ...productWithoutId } = parsed.input;

      yield { input: productWithoutId };
    } catch (error) {
      console.warn(
        chalk.yellow(`⚠️  Failed to parse line ${lineNumber}: ${error instanceof Error ? error.message : String(error)}`)
      );
    }
  }
}

/**
 * Convert async iterable to array of JSONL strings for BulkQueueManager
 */
async function collectJSONL<T>(
  iterable: AsyncIterable<T>
): Promise<string[]> {
  const lines: string[] = [];
  for await (const item of iterable) {
    lines.push(JSON.stringify(item));
  }
  return lines;
}

async function main(): Promise<void> {
  const program = new Command();

  program
    .name("prepare-benchmark")
    .description("Prepare store for benchmarking by generating and uploading test products")
    .requiredOption("--shop <shop>", "Shop domain (e.g., your-shop.myshopify.com)")
    .option("--products <count>", "Target number of products (approximate)", "1000")
    .option("--size <mb>", "Dataset size in MB (overrides --products if specified)")
    .option("--output-dir <path>", "Output directory for generated files", "./data")
    .option("--product-ids <path>", "Product IDs output file", "data/product_ids.txt")
    .option("--credentials <path>", "Custom credentials file path")
    .option("--skip-cleanup", "Keep temporary dataset file after upload", false)
    .option("--max-concurrent <number>", "Max concurrent bulk operations (1-5)", "5")
    .option("--bucket-count <number>", "Bucket count for speed optimization", "25")
    .option("--canary", "Route to canary environment", false)
    .option("--debug", "Enable debug logging", false);

  program.parse();

  const options = program.opts<{
    shop: string;
    products: string;
    size?: string;
    outputDir: string;
    productIds: string;
    credentials?: string;
    skipCleanup: boolean;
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

  console.log(chalk.bold.cyan("\n🚀 Benchmark Preparation\n"));

  // Determine generation mode: by count or by size
  let targetSizeMB: number | undefined;
  let targetCount: number | undefined;

  if (options.size) {
    // Size mode: generate by MB
    targetSizeMB = parseInt(options.size, 10);

    if (isNaN(targetSizeMB) || targetSizeMB < 0.01) {
      console.error(chalk.red("\n❌ Error: Invalid dataset size (minimum 0.01 MB)\n"));
      process.exit(1);
    }
  } else {
    // Count mode: generate exact number of products
    targetCount = parseInt(options.products, 10);

    if (isNaN(targetCount) || targetCount < 1) {
      console.error(chalk.red("\n❌ Error: Invalid product count (minimum 1)\n"));
      process.exit(1);
    }
  }

  console.log(chalk.gray(`Shop:              ${options.shop}`));
  if (targetCount) {
    console.log(chalk.gray(`Target products:   ${targetCount} (exact)`));
  } else {
    console.log(chalk.gray(`Dataset size:      ${targetSizeMB} MB (~${Math.floor(targetSizeMB! * 600)} products)`));
  }
  console.log(chalk.gray(`Concurrency:       ${maxConcurrent} parallel bulk operation${maxConcurrent > 1 ? "s" : ""}`));
  if (bucketCount) {
    console.log(chalk.gray(`Bucket Count:      ${bucketCount} (speed optimization enabled)`));
  }
  if (options.canary) {
    console.log(chalk.yellow(`Environment:       Canary (concurrent operations enabled)`));
  }
  console.log(chalk.gray(`Product IDs file:  ${options.productIds}\n`));

  // Ensure output directory exists
  if (!existsSync(options.outputDir)) {
    await mkdir(options.outputDir, { recursive: true });
  }

  const tempDatasetFile = `${options.outputDir}/temp_products_dataset.jsonl`;

  // Generate unique benchmark tag for isolating test data
  const benchmarkTag = `benchmark-${Date.now()}`;
  const benchmarkTagFile = `${options.outputDir}/benchmark-tag.txt`;

  try {
    // Track total script execution time
    const scriptStartTime = Date.now();

    // Step 1: Generate dataset
    console.log(chalk.bold("\n📦 Step 1: Generating product dataset\n"));
    console.log(chalk.gray(`Benchmark Tag:     ${benchmarkTag}`));
    console.log(chalk.gray(`Tag will be saved to: ${benchmarkTagFile}\n`));

    const genSpinner = ora("Generating product dataset...").start();

    const genResult = await generateProductsToFile({
      outputFile: tempDatasetFile,
      targetSizeMB,
      targetCount,
      benchmarkTag,
      onProgress: (stats) => {
        if (targetCount) {
          genSpinner.text = `Generating products: ${stats.productsGenerated} / ${targetCount} (${stats.percentComplete.toFixed(1)}%)`;
        } else {
          genSpinner.text = `Generating products: ${stats.productsGenerated} products (${stats.currentSizeMB.toFixed(2)} MB / ${stats.targetSizeMB} MB - ${stats.percentComplete.toFixed(1)}%)`;
        }
      }
    });

    genSpinner.succeed(`Generated ${genResult.productsGenerated} products (${genResult.currentSizeMB.toFixed(2)} MB)`);

    // Save benchmark tag for later use in extraction and cleanup
    await writeFile(benchmarkTagFile, benchmarkTag, "utf-8");
    console.log(chalk.gray(`Benchmark tag saved to: ${benchmarkTagFile}`));

    // Step 2: Validate credentials
    console.log(chalk.bold("\n🔐 Step 2: Validating credentials\n"));

    const credentialStore = new FileCredentialStore(options.credentials);
    const auth = new ShopifyAuth(credentialStore, { debug: options.debug });

    const authSpinner = ora("Validating credentials...").start();
    const validation = await auth.validateCredentials(options.shop);

    if (!validation.valid) {
      authSpinner.fail("Credential validation failed");
      console.error(chalk.red(`\n❌ Error: ${validation.error}\n`));
      console.error("Please ensure you have:");
      console.error("  1. Created a custom app in your Shopify admin");
      console.error("  2. Granted write_products scope");
      console.error("  3. Added credentials to ~/.product-update/credentials.json\n");
      process.exit(1);
    }

    authSpinner.succeed("Credentials validated");
    console.log(chalk.gray(`Scopes: ${validation.scopes.join(", ")}`));

    // Step 3: Upload products using bulk operations
    console.log(chalk.bold("\n📤 Step 3: Uploading products to store\n"));

    console.log(chalk.yellow(`⚠️  This will create ~${genResult.productsGenerated} products in ${options.shop}`));
    console.log(chalk.gray("Press Ctrl+C to cancel, or wait 3 seconds to continue...\n"));
    await new Promise((resolve) => setTimeout(resolve, 3000));

    const bulkOps = new BulkOperationManager(auth, undefined, options.debug, options.canary);

    const uploadSpinner = ora("Starting bulk upload...").start();

    // Track upload timing - START (includes all data prep + mutations)
    const uploadStartTime = Date.now();

    if (options.debug) {
      console.log(chalk.gray("\n[DEBUG] Creating product stream from file..."));
    }

    const productStream = streamCleanedProducts(tempDatasetFile);

    if (options.debug) {
      console.log(chalk.gray("[DEBUG] Collecting product data for bulk upload..."));
    }

    // Convert async iterable to JSONL array for BulkQueueManager
    uploadSpinner.text = "Collecting product data...";
    const productJSONL = await collectJSONL(productStream);
    uploadSpinner.text = `Collected ${productJSONL.length} products, preparing chunks...`;

    if (options.debug) {
      console.log(chalk.gray(`[DEBUG] Collected ${productJSONL.length} JSONL lines`));
    }

    try {
      // Create BulkQueueManager for concurrent uploads
      const queueManager = new BulkQueueManager(
        bulkOps,
        {
          shop: options.shop,
          maxConcurrent,
          maxFileSizeBytes: 100 * 1024 * 1024, // 100MB per chunk
          pollIntervalMs: 2000,
          bucketCount,
        },
        options.debug
      );

      // Chunk the workload
      uploadSpinner.text = "Splitting workload into chunks...";
      const chunks = queueManager.chunkWorkload(productJSONL);
      uploadSpinner.text = `Starting ${chunks.length} concurrent bulk operation${chunks.length > 1 ? "s" : ""}...`;

      if (options.debug) {
        console.log(chalk.gray(`[DEBUG] Created ${chunks.length} chunks`));
      }

      // Process all chunks with concurrency
      const operations = await queueManager.processChunks(
        chunks,
        PRODUCT_CREATE_MUTATION,
        (totalCompleted) => {
          uploadSpinner.text = `Uploading: ${totalCompleted} products processed`;

          if (options.debug) {
            console.log(chalk.gray(`\n[DEBUG] Progress update - Total: ${totalCompleted}`));
          }
        }
      );

      // Get summary
      const summary = queueManager.getSummary();

      if (summary.failed > 0) {
        uploadSpinner.fail(`Upload completed with ${summary.failed} failed operation${summary.failed > 1 ? "s" : ""}`);
        console.error(chalk.red(`\n❌ ${summary.failed} of ${summary.totalChunks} operations failed`));
        console.error(chalk.yellow(`✓ ${summary.totalObjectsCreated} products were created successfully\n`));

        // Show failed operation details
        const failedOps = operations.filter(op => op.status === "failed");
        failedOps.forEach((op, idx) => {
          console.error(chalk.red(`  Failed operation ${idx + 1}: ${op.error || "Unknown error"}`));
        });

        process.exit(1);
      }

      const uploadEndTime = Date.now();
      const uploadTotalTime = uploadEndTime - uploadStartTime;
      const uploadRate = summary.totalObjectsCreated / (uploadTotalTime / 1000);

      uploadSpinner.succeed(`Upload completed! ${summary.totalObjectsCreated} products created across ${summary.totalChunks} operation${summary.totalChunks > 1 ? "s" : ""}`);

      // Display performance metrics
      console.log(chalk.cyan("\n📊 Upload Performance:"));
      console.log(chalk.gray(`  Products created: ${summary.totalObjectsCreated.toLocaleString()}`));
      console.log(chalk.gray(`  Total time:       ${(uploadTotalTime / 1000).toFixed(1)}s`));
      console.log(chalk.gray(`  Rate:             ${uploadRate.toFixed(2)} products/sec`));
      console.log(chalk.gray(`  Operations:       ${summary.totalChunks} concurrent operation${summary.totalChunks > 1 ? "s" : ""}\n`));
    } catch (error) {
      uploadSpinner.fail("Upload failed with exception");
      console.error(chalk.red(`\n❌ Exception during upload: ${error instanceof Error ? error.message : String(error)}`));

      if (error instanceof Error && error.stack && options.debug) {
        console.error(chalk.gray(`\n[DEBUG] Stack trace:\n${error.stack}`));
      }

      process.exit(1);
    }

    // Step 4: Extract product IDs
    console.log(chalk.bold("\n🔍 Step 4: Extracting product IDs from store\n"));

    // Wait a moment for products to be indexed
    console.log(chalk.gray("Waiting 5 seconds for products to be indexed..."));
    await new Promise((resolve) => setTimeout(resolve, 5000));

    const extractSpinner = ora("Fetching product IDs...").start();

    const extractResult = await extractProductIds(auth, bulkOps, {
      shop: options.shop,
      outputFile: options.productIds,
      tag: benchmarkTag,
      onProgress: (count) => {
        extractSpinner.text = `Extracting product IDs: ${count} products found (tag: ${benchmarkTag})`;
      }
    });

    extractSpinner.succeed(`Extracted ${extractResult.productCount} product IDs`);
    console.log(chalk.gray(`Saved to: ${extractResult.outputFile}`));

    // Step 5: Create variants for products
    console.log(chalk.bold("\n🎨 Step 5: Creating variants for products\n"));

    const { readFile } = await import("node:fs/promises");

    // Read product IDs
    const variantSpinner = ora("Reading product IDs...").start();
    const productIdsContent = await readFile(options.productIds, "utf-8");
    const productIds = productIdsContent.split("\n").filter(line => line.trim());

    variantSpinner.text = `Found ${productIds.length} products, generating variant data...`;

    // Define variant colors and sizes (matching what's in productOptions)
    const VARIANT_COLORS = ["Red", "Blue", "Green"] as const;
    const VARIANT_SIZES = ["Small", "Medium", "Large"] as const;

    // Generate variant data for productVariantsBulkCreate
    // Each product already has 1 default variant (Red/Small) created by productOptions
    // We need to create the remaining 8 variants (excluding Red/Small)
    const generateVariantData = async function* () {
      for (const productId of productIds) {
        const variants: Array<{
          optionValues: Array<{ optionName: string; name: string }>;
          price: string;
        }> = [];

        // Generate all 9 combinations, but skip the first one (Red/Small) which already exists
        let isFirst = true;
        for (const color of VARIANT_COLORS) {
          for (const size of VARIANT_SIZES) {
            // Skip Red/Small as it's already created by productOptions
            if (isFirst) {
              isFirst = false;
              continue;
            }

            const basePrice = 19.99 + Math.random() * 80;
            const priceVariation = Math.random() * 5;
            const variantPrice = (basePrice + priceVariation).toFixed(2);

            variants.push({
              optionValues: [
                { optionName: "Color", name: color },
                { optionName: "Size", name: size }
              ],
              price: variantPrice
            });
          }
        }

        yield {
          productId,
          variants
        };
      }
    };

    const VARIANT_CREATE_MUTATION = `
mutation call($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkCreate(productId: $productId, variants: $variants) {
    productVariants {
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

    variantSpinner.text = "Collecting variant data...";

    // Track variant creation timing - START (includes all data prep + mutations)
    const variantStartTime = Date.now();

    // Collect variant data for BulkQueueManager
    const variantJSONL = await collectJSONL(generateVariantData());
    variantSpinner.text = `Collected ${variantJSONL.length} variant operations, preparing chunks...`;

    if (options.debug) {
      console.log(chalk.gray(`[DEBUG] Collected ${variantJSONL.length} variant operations`));
    }

    try {
      // Create BulkQueueManager for concurrent variant creation
      const variantQueueManager = new BulkQueueManager(
        bulkOps,
        {
          shop: options.shop,
          maxConcurrent,
          maxFileSizeBytes: 100 * 1024 * 1024, // 100MB per chunk
          pollIntervalMs: 2000,
          bucketCount,
        },
        options.debug
      );

      // Chunk the workload
      variantSpinner.text = "Splitting variant workload into chunks...";
      const variantChunks = variantQueueManager.chunkWorkload(variantJSONL);
      variantSpinner.text = `Starting ${variantChunks.length} concurrent bulk operation${variantChunks.length > 1 ? "s" : ""} for variants...`;

      if (options.debug) {
        console.log(chalk.gray(`[DEBUG] Created ${variantChunks.length} variant chunks`));
      }

      // Process all chunks with concurrency
      const variantOperations = await variantQueueManager.processChunks(
        variantChunks,
        VARIANT_CREATE_MUTATION,
        (totalCompleted) => {
          variantSpinner.text = `Creating variants: ${totalCompleted} operations processed`;

          if (options.debug) {
            console.log(chalk.gray(`\n[DEBUG] Variant progress - Total: ${totalCompleted}`));
          }
        }
      );

      // Get summary
      const variantSummary = variantQueueManager.getSummary();

      if (variantSummary.failed > 0) {
        variantSpinner.fail(`Variant creation completed with ${variantSummary.failed} failed operation${variantSummary.failed > 1 ? "s" : ""}`);
        console.error(chalk.red(`\n❌ ${variantSummary.failed} of ${variantSummary.totalChunks} operations failed`));
        console.error(chalk.yellow(`✓ ${variantSummary.totalObjectsCreated} variant operations completed successfully\n`));

        // Show failed operation details
        const failedOps = variantOperations.filter(op => op.status === "failed");
        failedOps.forEach((op, idx) => {
          console.error(chalk.red(`  Failed operation ${idx + 1}: ${op.error || "Unknown error"}`));
        });

        // Don't exit - variants failed but products are still created
        console.log(chalk.yellow("⚠️  Products were created but some variants failed. Continuing...\n"));
      } else {
        const variantEndTime = Date.now();
        const variantTotalTime = variantEndTime - variantStartTime;
        const actualVariants = variantSummary.totalObjectsCreated * 8; // Each operation creates 8 variants
        const variantRate = actualVariants / (variantTotalTime / 1000); // Rate based on actual variants created

        variantSpinner.succeed(`Variants created! ${variantSummary.totalObjectsCreated} operations processed across ${variantSummary.totalChunks} operation${variantSummary.totalChunks > 1 ? "s" : ""}`);

        // Display performance metrics
        console.log(chalk.cyan("\n📊 Variant Creation Performance:"));
        console.log(chalk.gray(`  Variants created:     ~${actualVariants.toLocaleString()} variants`));
        console.log(chalk.gray(`  Operations processed: ${variantSummary.totalObjectsCreated.toLocaleString()} (8 variants per operation)`));
        console.log(chalk.gray(`  Total time:           ${(variantTotalTime / 1000).toFixed(1)}s`));
        console.log(chalk.gray(`  Rate:                 ${variantRate.toFixed(2)} variants/sec`));
        console.log(chalk.gray(`  Chunks:               ${variantSummary.totalChunks} concurrent operation${variantSummary.totalChunks > 1 ? "s" : ""}\n`));

        // Debug: Show operation details
        if (options.debug) {
          console.log(chalk.gray(`\n[DEBUG] Variant operations completed successfully`));
          console.log(chalk.gray(`[DEBUG] Total chunks: ${variantSummary.totalChunks}`));
          console.log(chalk.gray(`[DEBUG] Total operations: ${variantSummary.totalObjectsCreated}`));
          console.log(chalk.gray(`[DEBUG] Completed: ${variantSummary.completed}`));
          console.log(chalk.gray(`[DEBUG] Failed: ${variantSummary.failed}`));
        }
      }
    } catch (error) {
      variantSpinner.fail("Variant creation failed with exception");
      console.error(chalk.red(`\n❌ Exception during variant creation: ${error instanceof Error ? error.message : String(error)}`));

      if (error instanceof Error && error.stack && options.debug) {
        console.error(chalk.gray(`\n[DEBUG] Stack trace:\n${error.stack}`));
      }

      // Don't exit - variants failed but products are still created
      console.log(chalk.yellow("\n⚠️  Products were created but variants failed. Continuing...\n"));
    }

    // Step 6: Cleanup
    if (!options.skipCleanup) {
      const cleanupSpinner = ora("Cleaning up temporary files...").start();
      try {
        await unlink(tempDatasetFile);
        cleanupSpinner.succeed("Cleanup complete");
      } catch (error) {
        cleanupSpinner.warn("Could not delete temporary file");
      }
    } else {
      console.log(chalk.gray(`\nTemporary dataset saved: ${tempDatasetFile}`));
    }

    // Calculate total script time
    const scriptEndTime = Date.now();
    const totalScriptTime = scriptEndTime - scriptStartTime;

    // Success summary
    console.log(chalk.bold.green("\n✅ Benchmark preparation complete!\n"));
    console.log(chalk.cyan("📊 Total Preparation Time:"));
    console.log(chalk.gray(`  Total time: ${(totalScriptTime / 1000).toFixed(1)}s (${(totalScriptTime / 60000).toFixed(1)} minutes)\n`));
    console.log(chalk.gray("Next steps:"));
    console.log(chalk.gray(`  1. Run benchmark: tsx benchmark.ts --shop ${options.shop} --products ${options.productIds}`));
    console.log(chalk.gray(`  2. Or: npm run benchmark -- --shop ${options.shop}\n`));

  } catch (error) {
    console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));

    if (error instanceof Error && error.stack) {
      console.error(chalk.gray(error.stack));
    }

    process.exit(1);
  }
}

// Run main function
main().catch((error) => {
  console.error(chalk.red(`\n❌ Unhandled error: ${error instanceof Error ? error.message : String(error)}\n`));
  process.exit(1);
});
