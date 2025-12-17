#!/usr/bin/env node

/**
 * Shopify API Performance Benchmark
 * Compare Bulk Operations vs Synchronous API performance
 */

import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { ShopifyAuth, FileCredentialStore } from "./lib/auth.js";
import { BulkOperationManager } from "./lib/bulk-operations.js";
import { BenchmarkRunner } from "./lib/benchmark-runner.js";
import { MetricsCollector } from "./lib/metrics-collector.js";

/**
 * Format time in the most appropriate unit
 */
function formatTime(ms: number): { value: string; unit: string; unitLong: string } {
  const seconds = ms / 1000;
  const minutes = seconds / 60;
  const hours = minutes / 60;

  if (hours >= 1) {
    return { value: hours.toFixed(2), unit: "hrs", unitLong: "hours" };
  } else if (minutes >= 1) {
    return { value: minutes.toFixed(2), unit: "min", unitLong: "minutes" };
  } else {
    return { value: seconds.toFixed(2), unit: "sec", unitLong: "seconds" };
  }
}

/**
 * Parse header strings into a Record<string, string>
 * Format: "Header-Name: value" or "Header-Name=value"
 */
function parseHeaders(headerStrings: string[] | undefined): Record<string, string> {
  if (!headerStrings || headerStrings.length === 0) {
    return {};
  }

  const headers: Record<string, string> = {};
  for (const header of headerStrings) {
    // Support both "Key: Value" and "Key=Value" formats
    const colonIndex = header.indexOf(":");
    const equalsIndex = header.indexOf("=");

    let separatorIndex: number;
    if (colonIndex === -1 && equalsIndex === -1) {
      console.warn(chalk.yellow(`Warning: Invalid header format "${header}". Use "Header-Name: value" or "Header-Name=value"`));
      continue;
    } else if (colonIndex === -1) {
      separatorIndex = equalsIndex;
    } else if (equalsIndex === -1) {
      separatorIndex = colonIndex;
    } else {
      separatorIndex = Math.min(colonIndex, equalsIndex);
    }

    const key = header.substring(0, separatorIndex).trim();
    const value = header.substring(separatorIndex + 1).trim();

    if (key && value) {
      headers[key] = value;
    }
  }

  return headers;
}

/**
 * Collect multiple --header options into an array
 */
function collectHeaders(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

const program = new Command();

program
  .name("shopify-benchmark")
  .description("Benchmark Shopify Bulk Operations vs Synchronous API performance")
  .version("1.0.0");

program
  .command("run")
  .description("Run the benchmark")
  .option("--shop <shop>", "Test shop domain (e.g., test-shop.myshopify.com)")
  .option(
    "--workload <type>",
    "Workload type: products, customers, orders, metaobjects",
    "products"
  )
  .option(
    "--mutation <type>",
    "Mutation type: productCreate, metafieldsSet",
    "productCreate"
  )
  .option(
    "--count <number>",
    "Number of resources to create per method",
    "100"
  )
  .option(
    "--methods <methods>",
    "Comma-separated methods to test: sync, bulk, or both",
    "both"
  )
  .option(
    "--output <path>",
    "Output directory for results and graphs",
    "./benchmark-results"
  )
  .option("--debug", "Enable debug logging", false)
  .option(
    "--credentials <path>",
    "Path to credentials file (default: ~/.shopify-bulk-operations/credentials.json)"
  )
  .option(
    "--bucket-count <number>",
    "Bucket count for bulk operations"
  )
  .option(
    "--header <header>",
    "Custom header (can be used multiple times, format: 'Header-Name: value')",
    collectHeaders,
    []
  )
  .action(async (options) => {
    const { shop, workload, mutation, count, methods, output, debug, credentials, bucketCount, header } = options;
    const customHeaders = parseHeaders(header);

    // Validate required options
    if (!shop) {
      console.error(chalk.red("\nError: --shop is required\n"));
      process.exit(1);
    }

    const resourceCount = parseInt(count, 10);
    if (isNaN(resourceCount) || resourceCount <= 0) {
      console.error(chalk.red("\nError: --count must be a positive number\n"));
      process.exit(1);
    }

    const testMethods = methods.toLowerCase().split(",").map((m: string) => m.trim());
    const validMethods = ["sync", "bulk"];

    for (const method of testMethods) {
      if (method !== "both" && !validMethods.includes(method)) {
        console.error(chalk.red(`\nError: Invalid method "${method}". Use: sync, bulk, or both\n`));
        process.exit(1);
      }
    }

    const enableSync = testMethods.includes("both") || testMethods.includes("sync");
    const enableBulk = testMethods.includes("both") || testMethods.includes("bulk");

    console.log(chalk.bold.cyan("\n⚡ Shopify API Performance Benchmark\n"));
    console.log(chalk.gray(`Shop:        ${shop}`));
    console.log(chalk.gray(`Workload:    ${workload}`));
    console.log(chalk.gray(`Mutation:    ${mutation}`));
    console.log(chalk.gray(`Count:       ${resourceCount} resources per method`));
    console.log(chalk.gray(`Methods:     ${enableSync ? "Sync" : ""}${enableSync && enableBulk ? " + " : ""}${enableBulk ? "Bulk" : ""}`));
    console.log(chalk.gray(`Output:      ${output}`));
    if (Object.keys(customHeaders).length > 0) {
      console.log(chalk.gray(`Headers:     ${Object.entries(customHeaders).map(([k, v]) => `${k}: ${v}`).join(", ")}`));
    }
    console.log();

    // Initialize auth
    const credentialStore = new FileCredentialStore(credentials);
    const auth = new ShopifyAuth(credentialStore, { debug, customHeaders });

    // Validate credentials
    const validateSpinner = ora("Validating credentials...").start();

    try {
      const validation = await auth.validateCredentials(shop);

      if (!validation.valid) {
        validateSpinner.fail(chalk.red(`Shop authentication failed`));
        console.error(chalk.red(`Error: ${validation.error}`));
        process.exit(1);
      }

      validateSpinner.succeed(chalk.green("Credentials validated"));
      console.log(chalk.gray(`Scopes: ${validation.scopes.join(", ")}\n`));
    } catch (error) {
      validateSpinner.fail(chalk.red("Credential validation failed"));
      console.error(error);
      process.exit(1);
    }

    // Parse bucket count if provided
    const parsedBucketCount = bucketCount ? parseInt(bucketCount, 10) : undefined;
    if (bucketCount && (isNaN(parsedBucketCount!) || parsedBucketCount! <= 0)) {
      console.error(chalk.red("\nError: --bucket-count must be a positive number\n"));
      process.exit(1);
    }

    // Initialize benchmark components
    const bulkOps = new BulkOperationManager(auth, debug);
    const metricsCollector = new MetricsCollector(output, resourceCount);
    const benchmarkRunner = new BenchmarkRunner(
      auth,
      bulkOps,
      metricsCollector,
      debug
    );

    // Run benchmarks
    console.log(chalk.bold.yellow("🏁 Starting benchmark...\n"));

    try {
      // Build config object
      const benchmarkConfig: {
        shop: string;
        workload: string;
        mutation: string;
        resourceCount: number;
        enableSync: boolean;
        enableBulk: boolean;
        bucketCount?: number;
      } = {
        shop,
        workload,
        mutation,
        resourceCount,
        enableSync,
        enableBulk,
      };

      // Add bucket count if provided
      if (parsedBucketCount !== undefined) {
        benchmarkConfig.bucketCount = parsedBucketCount;
      }

      const results = await benchmarkRunner.run(benchmarkConfig);

      // Display results
      console.log(chalk.bold.cyan("\n📊 Benchmark Results\n"));

      if (results.sync) {
        const time = formatTime(results.sync.totalTimeMs);
        console.log(chalk.bold("Synchronous API:"));
        console.log(chalk.gray(`  Total time:        ${time.value} ${time.unit}`));
        console.log(chalk.gray(`  Resources created: ${results.sync.resourcesCreated}`));
        console.log(chalk.gray(`  Rate:              ${results.sync.resourcesPerSecond.toFixed(2)}/sec`));
        console.log(chalk.gray(`  Throttles:         ${results.sync.throttles || 0}`));
        console.log(chalk.gray(`  Errors:            ${results.sync.errors}\n`));
      }

      if (results.bulk) {
        const time = formatTime(results.bulk.totalTimeMs);
        const inputSizeMB = results.bulk.inputSizeBytes
          ? (results.bulk.inputSizeBytes / (1024 * 1024)).toFixed(2)
          : "N/A";
        console.log(chalk.bold("Bulk Operations API:"));
        console.log(chalk.gray(`  Input size:        ${inputSizeMB} MB`));
        console.log(chalk.gray(`  Total time:        ${time.value} ${time.unit}`));
        console.log(chalk.gray(`  Resources created: ${results.bulk.resourcesCreated}`));
        console.log(chalk.gray(`  Rate:              ${results.bulk.resourcesPerSecond.toFixed(2)}/sec`));
        console.log(chalk.gray(`  Errors:            ${results.bulk.errors}`));

        if (results.bulk.operationIds && results.bulk.operationIds.length > 0) {
          console.log(chalk.gray(`  Operation IDs:     ${results.bulk.operationIds.length} operation(s)`));
          results.bulk.operationIds.forEach((id: string, index: number) => {
            console.log(chalk.gray(`    ${index + 1}. ${id}`));
          });
        }
        console.log();
      }

      if (results.sync && results.bulk) {
        const speedup = results.bulk.totalTimeMs / results.sync.totalTimeMs;
        const winner = speedup > 1 ? "Synchronous" : "Bulk Operations";
        const percentage = Math.abs((1 - speedup) * 100).toFixed(1);

        console.log(chalk.bold.green(`Winner: ${winner}`));
        console.log(chalk.gray(`  ${winner} was ${percentage}% faster\n`));
      }

      console.log(chalk.gray(`\nResults saved to: ${output}`));
      console.log(chalk.gray(`  - metrics.json (raw data)`));
      console.log(chalk.gray(`  - comparison.png (performance chart)`));
      console.log(chalk.gray(`  - comparison.html (interactive chart)\n`));

      console.log(chalk.bold.green("✅ Benchmark completed!\n"));
    } catch (error) {
      console.error(chalk.red("\n❌ Benchmark failed:"));
      console.error(error);
      process.exit(1);
    }
  });

program
  .command("list-running")
  .description("List currently running bulk operations")
  .requiredOption("--shop <shop>", "Shop domain (e.g., test-shop.myshopify.com)")
  .option(
    "--credentials <path>",
    "Path to credentials file (default: ~/.shopify-bulk-operations/credentials.json)"
  )
  .option("--debug", "Enable debug logging", false)
  .option(
    "--header <header>",
    "Custom header (can be used multiple times, format: 'Header-Name: value')",
    collectHeaders,
    []
  )
  .action(async (options) => {
    const { shop, credentials, debug, header } = options;
    const customHeaders = parseHeaders(header);

    console.log(chalk.bold.cyan("\n🔍 Checking Running Bulk Operations\n"));
    console.log(chalk.gray(`Shop: ${shop}\n`));

    // Initialize auth
    const credentialStore = new FileCredentialStore(credentials);
    const auth = new ShopifyAuth(credentialStore, { debug, customHeaders });

    // Initialize bulk ops manager
    const bulkOps = new BulkOperationManager(auth, debug);

    try {
      const running = await bulkOps.getRunningBulkOperations(shop);

      if (running.length === 0) {
        console.log(chalk.green("✓ No running bulk operations found\n"));
        return;
      }

      console.log(chalk.yellow(`Found ${running.length} running operation(s):\n`));

      for (const op of running) {
        console.log(chalk.bold(`Operation ID: ${op.id}`));
        console.log(chalk.gray(`  Status:       ${op.status}`));
        console.log(chalk.gray(`  Created:      ${op.createdAt}`));
        console.log(chalk.gray(`  Object Count: ${op.objectCount || '0'}\n`));
      }
    } catch (error) {
      console.error(chalk.red("\n❌ Failed to list operations:"));
      console.error(error);
      process.exit(1);
    }
  });

program
  .command("concurrency")
  .description("Benchmark 5 concurrent bulk operations vs 1 single operation")
  .requiredOption("--shop <shop>", "Test shop domain (e.g., test-shop.myshopify.com)")
  .option(
    "--workload <type>",
    "Workload type: products, customers, orders, metaobjects",
    "products"
  )
  .option(
    "--mutation <type>",
    "Mutation type: productCreate, metafieldsSet",
    "productCreate"
  )
  .option(
    "--count <number>",
    "Number of resources to create per test",
    "1000"
  )
  .option("--debug", "Enable debug logging", false)
  .option(
    "--credentials <path>",
    "Path to credentials file (default: ~/.shopify-bulk-operations/credentials.json)"
  )
  .option(
    "--bucket-count <number>",
    "Bucket count for bulk operations"
  )
  .option(
    "--header <header>",
    "Custom header (can be used multiple times, format: 'Header-Name: value')",
    collectHeaders,
    []
  )
  .action(async (options) => {
    const { shop, workload, mutation, count, debug, credentials, bucketCount, header } = options;
    const customHeaders = parseHeaders(header);

    const resourceCount = parseInt(count, 10);
    if (isNaN(resourceCount) || resourceCount <= 0) {
      console.error(chalk.red("\nError: --count must be a positive number\n"));
      process.exit(1);
    }

    // Parse bucket count if provided
    const parsedBucketCount = bucketCount ? parseInt(bucketCount, 10) : undefined;
    if (bucketCount && (isNaN(parsedBucketCount!) || parsedBucketCount! <= 0)) {
      console.error(chalk.red("\nError: --bucket-count must be a positive number\n"));
      process.exit(1);
    }

    // Initialize auth
    const credentialStore = new FileCredentialStore(credentials);
    const auth = new ShopifyAuth(credentialStore, { debug, customHeaders });

    // Validate credentials
    const validateSpinner = ora("Validating credentials...").start();

    try {
      const validation = await auth.validateCredentials(shop);

      if (!validation.valid) {
        validateSpinner.fail(chalk.red(`Shop authentication failed`));
        console.error(chalk.red(`Error: ${validation.error}`));
        process.exit(1);
      }

      validateSpinner.succeed(chalk.green("Credentials validated"));
      console.log(chalk.gray(`Scopes: ${validation.scopes.join(", ")}\n`));
    } catch (error) {
      validateSpinner.fail(chalk.red("Credential validation failed"));
      console.error(error);
      process.exit(1);
    }

    // Initialize benchmark components
    const bulkOps = new BulkOperationManager(auth, debug);
    const metricsCollector = new MetricsCollector("./benchmark-results", resourceCount);
    const benchmarkRunner = new BenchmarkRunner(
      auth,
      bulkOps,
      metricsCollector,
      debug
    );

    try {
      const benchmarkConfig: {
        shop: string;
        workload: string;
        mutation: string;
        resourceCount: number;
        bucketCount?: number;
      } = {
        shop,
        workload,
        mutation,
        resourceCount,
      };

      // Add bucket count if provided
      if (parsedBucketCount !== undefined) {
        benchmarkConfig.bucketCount = parsedBucketCount;
      }

      const results = await benchmarkRunner.runConcurrencyBenchmark(benchmarkConfig);

      // Display results
      console.log(chalk.bold.cyan("\n📊 Concurrency Benchmark Results\n"));

      const formatTime = (ms: number) => {
        const seconds = ms / 1000;
        const minutes = seconds / 60;
        if (minutes >= 1) {
          return `${minutes.toFixed(2)} min`;
        } else {
          return `${seconds.toFixed(2)} sec`;
        }
      };

      console.log(chalk.bold("5 Concurrent Operations:"));
      console.log(chalk.gray(`  Total time:        ${formatTime(results.concurrent5.totalTimeMs)}`));
      console.log(chalk.gray(`  Resources created: ${results.concurrent5.resourcesCreated}`));
      console.log(chalk.gray(`  Rate:              ${(results.concurrent5.resourcesCreated / (results.concurrent5.totalTimeMs / 1000)).toFixed(2)}/sec`));
      console.log(chalk.gray(`  Errors:            ${results.concurrent5.errors}`));

      if (results.concurrent5.operationIds && results.concurrent5.operationIds.length > 0) {
        console.log(chalk.gray(`  Operation IDs:     ${results.concurrent5.operationIds.length} operation(s)`));
        results.concurrent5.operationIds.forEach((id: string, index: number) => {
          console.log(chalk.gray(`    ${index + 1}. ${id}`));
        });
      }
      console.log();

      console.log(chalk.bold("1 Single Operation:"));
      console.log(chalk.gray(`  Total time:        ${formatTime(results.single.totalTimeMs)}`));
      console.log(chalk.gray(`  Resources created: ${results.single.resourcesCreated}`));
      console.log(chalk.gray(`  Rate:              ${(results.single.resourcesCreated / (results.single.totalTimeMs / 1000)).toFixed(2)}/sec`));
      console.log(chalk.gray(`  Errors:            ${results.single.errors}`));

      if (results.single.operationIds && results.single.operationIds.length > 0) {
        console.log(chalk.gray(`  Operation IDs:     ${results.single.operationIds.length} operation(s)`));
        results.single.operationIds.forEach((id: string, index: number) => {
          console.log(chalk.gray(`    ${index + 1}. ${id}`));
        });
      }
      console.log();

      const speedup = results.single.totalTimeMs / results.concurrent5.totalTimeMs;
      const winner = speedup > 1 ? "5 Concurrent" : "1 Single";
      const percentage = Math.abs((1 - speedup) * 100).toFixed(1);

      console.log(chalk.bold.green(`Winner: ${winner}`));
      console.log(chalk.gray(`  ${winner} was ${percentage}% faster\n`));

      console.log(chalk.bold.green("✅ Concurrency benchmark completed!\n"));
    } catch (error) {
      console.error(chalk.red("\n❌ Benchmark failed:"));
      console.error(error);
      process.exit(1);
    }
  });

program
  .command("generate-input")
  .description("Generate JSONL input file for bulk operations")
  .option(
    "--mutation <type>",
    "Mutation type: productCreate, metafieldsSet",
    "productCreate"
  )
  .option(
    "--count <number>",
    "Number of resources to generate",
    "100"
  )
  .option(
    "--output <path>",
    "Output file path for the JSONL",
    "./bulk-input.jsonl"
  )
  .option(
    "--product-id <id>",
    "Product ID for metafieldsSet mutations (required for metafieldsSet)"
  )
  .action(async (options) => {
    const { mutation, count, output, productId } = options;

    const resourceCount = parseInt(count, 10);
    if (isNaN(resourceCount) || resourceCount <= 0) {
      console.error(chalk.red("\nError: --count must be a positive number\n"));
      process.exit(1);
    }

    console.log(chalk.bold.cyan("\n📝 Generating JSONL Input\n"));
    console.log(chalk.gray(`Mutation:    ${mutation}`));
    console.log(chalk.gray(`Count:       ${resourceCount}`));
    console.log(chalk.gray(`Output:      ${output}\n`));

    try {
      const { writeFile } = await import("fs/promises");
      const { ProductWorkload } = await import("./workloads/product-workload.js");
      const { MetafieldWorkload } = await import("./workloads/metafield-workload.js");

      let jsonlLines: string[];

      if (mutation === "productCreate") {
        const workload = new ProductWorkload(resourceCount);
        jsonlLines = workload.generateBulk();
        console.log(chalk.green(`✓ Generated ${jsonlLines.length} product inputs`));
      } else if (mutation === "metafieldsSet") {
        if (!productId) {
          console.error(chalk.red("\nError: --product-id is required for metafieldsSet\n"));
          console.error(chalk.gray("Example: gid://shopify/Product/1234567890\n"));
          process.exit(1);
        }

        const workload = new MetafieldWorkload(resourceCount, productId, 25);
        jsonlLines = workload.generateBulk();
        console.log(chalk.green(`✓ Generated ${jsonlLines.length} metafield operations (${resourceCount} total metafields)`));
      } else {
        console.error(chalk.red(`\nError: Unsupported mutation type: ${mutation}\n`));
        console.error(chalk.gray("Supported types: productCreate, metafieldsSet\n"));
        process.exit(1);
      }

      // Write to file
      const jsonlContent = jsonlLines.join("\n") + "\n";
      await writeFile(output, jsonlContent, "utf-8");

      console.log(chalk.green(`✓ Wrote ${jsonlLines.length} lines to ${output}`));
      console.log(chalk.gray(`File size: ${(jsonlContent.length / 1024).toFixed(2)} KB\n`));
      console.log(chalk.bold.green("✅ JSONL input file generated!\n"));
    } catch (error) {
      console.error(chalk.red("\n❌ Failed to generate input:"));
      console.error(error);
      process.exit(1);
    }
  });

program.parse();
