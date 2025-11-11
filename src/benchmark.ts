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
    "Path to credentials file (default: ~/.shopify-store-copy/credentials.json)"
  )
  .action(async (options) => {
    const { shop, workload, count, methods, output, debug, credentials } = options;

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
    console.log(chalk.gray(`Count:       ${resourceCount} resources per method`));
    console.log(chalk.gray(`Methods:     ${enableSync ? "Sync" : ""}${enableSync && enableBulk ? " + " : ""}${enableBulk ? "Bulk" : ""}`));
    console.log(chalk.gray(`Output:      ${output}\n`));

    // Initialize auth
    const credentialStore = new FileCredentialStore(credentials);
    const auth = new ShopifyAuth(credentialStore);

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
    const bulkOps = new BulkOperationManager(auth, undefined, debug);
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
      const results = await benchmarkRunner.run({
        shop,
        workload,
        resourceCount,
        enableSync,
        enableBulk,
      });

      // Display results
      console.log(chalk.bold.cyan("\n📊 Benchmark Results\n"));

      if (results.sync) {
        const totalHours = (results.sync.totalTimeMs / (1000 * 60 * 60)).toFixed(2);
        console.log(chalk.bold("Synchronous API:"));
        console.log(chalk.gray(`  Total time:        ${totalHours} hours (${results.sync.totalTimeMs}ms)`));
        console.log(chalk.gray(`  Resources created: ${results.sync.resourcesCreated}`));
        console.log(chalk.gray(`  Rate:              ${results.sync.resourcesPerSecond.toFixed(2)}/sec`));
        console.log(chalk.gray(`  Throttles:         ${results.sync.throttles || 0}`));
        console.log(chalk.gray(`  Errors:            ${results.sync.errors}\n`));
      }

      if (results.bulk) {
        const totalHours = (results.bulk.totalTimeMs / (1000 * 60 * 60)).toFixed(2);
        console.log(chalk.bold("Bulk Operations API:"));
        console.log(chalk.gray(`  Total time:        ${totalHours} hours (${results.bulk.totalTimeMs}ms)`));
        console.log(chalk.gray(`  Resources created: ${results.bulk.resourcesCreated}`));
        console.log(chalk.gray(`  Rate:              ${results.bulk.resourcesPerSecond.toFixed(2)}/sec`));
        console.log(chalk.gray(`  Errors:            ${results.bulk.errors}\n`));
      }

      if (results.sync && results.bulk) {
        const speedup = results.bulk.totalTimeMs / results.sync.totalTimeMs;
        const winner = speedup > 1 ? "Bulk Operations" : "Synchronous";
        const percentage = Math.abs((1 - speedup) * 100).toFixed(1);

        console.log(chalk.bold.green(`Winner: ${winner}`));
        console.log(chalk.gray(`  ${winner} was ${percentage}% ${speedup > 1 ? "faster" : "slower"}\n`));
      }

      console.log(chalk.gray(`\nResults saved to: ${output}`));
      console.log(chalk.gray(`  - metrics.json (raw data)`));
      console.log(chalk.gray(`  - comparison.png (performance chart)\n`));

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
    "Path to credentials file (default: ~/.shopify-store-copy/credentials.json)"
  )
  .action(async (options) => {
    const { shop, credentials } = options;

    console.log(chalk.bold.cyan("\n🔍 Checking Running Bulk Operations\n"));
    console.log(chalk.gray(`Shop: ${shop}\n`));

    // Initialize auth
    const credentialStore = new FileCredentialStore(credentials);
    const auth = new ShopifyAuth(credentialStore);

    // Initialize bulk ops manager
    const bulkOps = new BulkOperationManager(auth);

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

program.parse();
