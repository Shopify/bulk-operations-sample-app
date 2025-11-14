#!/usr/bin/env node

/**
 * Shopify Store Copy CLI
 * Main entry point for the store-to-store data migration tool
 */

import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { ShopifyAuth, FileCredentialStore } from "./lib/auth.js";
import { BulkOperationManager } from "./lib/bulk-operations.js";
import { IDMapper } from "./lib/id-mapper.js";
import { ResourceTransformer } from "./lib/transformer.js";
import { SchemaIntrospector } from "./lib/schema-introspector.js";
import { ProductsResourceHandler } from "./resources/products.js";
import { CustomersResourceHandler } from "./resources/customers.js";
import { OrdersResourceHandler } from "./resources/orders.js";
import { ExportCache } from "./lib/export-cache.js";
import type { ResourceType } from "./types/index.js";

const program = new Command();

program
  .name("store-copy")
  .description("Copy Shopify store data between shops using bulk operations")
  .version("1.0.0")
  .option("--from <shop>", "Source shop domain (e.g., shop-a.myshopify.com)")
  .option("--to <shop>", "Destination shop domain (e.g., shop-b.myshopify.com)")
  .option(
    "--for <resources>",
    "Comma-separated resource types (products,customers,orders,discounts,content)"
  )
  .option("--dry-run", "Validate without executing", false)
  .option("--resume", "Use cached export if available (skip re-export)", false)
  .option("--force-export", "Force fresh export, ignore cache", false)
  .option("--cancel-previous-export", "Cancel any running bulk operation before starting", false)
  .option("--debug", "Enable debug logging", false)
  .option("--canary", "Force routing to canary environment", false)
  .option(
    "--credentials <path>",
    "Path to credentials file (default: ~/.shopify-bulk-operations/credentials.json)"
  )
  .action(async (options) => {
    const { from, to, for: resourcesStr, dryRun, resume, forceExport, cancelPreviousExport, debug, canary, credentials } = options;

    // Validate required options
    if (!from || !to || !resourcesStr) {
      console.error(chalk.red("\nError: --from, --to, and --for are required options\n"));
      process.exit(1);
    }

    console.log(chalk.bold.cyan("\n🏪 Shopify Store Copy Tool\n"));

    // Parse resources
    const resources = resourcesStr.split(",").map((r: string) => r.trim()) as ResourceType[];

    console.log(chalk.gray(`Source:      ${from}`));
    console.log(chalk.gray(`Destination: ${to}`));
    console.log(chalk.gray(`Resources:   ${resources.join(", ")}`));
    console.log(chalk.gray(`Dry Run:     ${dryRun ? "Yes" : "No"}\n`));

    // Initialize auth - default to file-based credentials at standard location
    // Use env credentials only if explicitly no file exists at default location
    const credentialStore = new FileCredentialStore(credentials);

    const auth = new ShopifyAuth(credentialStore, { debug });

    // Validate credentials
    const validateSpinner = ora("Validating credentials...").start();

    try {
      const [sourceValidation, destValidation] = await Promise.all([
        auth.validateCredentials(from),
        auth.validateCredentials(to),
      ]);

      if (!sourceValidation.valid) {
        validateSpinner.fail(chalk.red(`Source shop authentication failed`));
        console.error(chalk.red(`Error: ${sourceValidation.error}`));
        process.exit(1);
      }

      if (!destValidation.valid) {
        validateSpinner.fail(chalk.red(`Destination shop authentication failed`));
        console.error(chalk.red(`Error: ${destValidation.error}`));
        process.exit(1);
      }

      validateSpinner.succeed(
        chalk.green("Credentials validated for both source and destination shops")
      );

      console.log(chalk.gray(`Source scopes:      ${sourceValidation.scopes.join(", ")}`));
      console.log(chalk.gray(`Destination scopes: ${destValidation.scopes.join(", ")}\n`));
    } catch (error) {
      validateSpinner.fail(chalk.red("Credential validation failed"));
      console.error(error);
      process.exit(1);
    }

    // Initialize export cache
    const exportCache = new ExportCache();

    // Initialize core modules
    const bulkOps = new BulkOperationManager(auth, exportCache, debug, canary);
    const idMapper = await IDMapper.create(from, to);
    const schemaIntrospector = new SchemaIntrospector();
    const transformer = new ResourceTransformer(idMapper, schemaIntrospector);

    // Show mappings path
    const mappingsPath = idMapper.getPath();
    if (mappingsPath) {
      console.log(chalk.gray(`ID mappings:     ${mappingsPath}\n`));
    }

    // Initialize schema introspection
    await schemaIntrospector.initialize();

    // Build dependency graph for requested resources
    const dependencyGraph = await schemaIntrospector.buildDependencyGraph(resources);
    const sortedResources = schemaIntrospector.topologicalSort(dependencyGraph);

    console.log(
      chalk.gray(
        `\nResource order (by dependencies): ${sortedResources.join(" → ")}\n`
      )
    );

    // Cancel any running bulk operation if requested
    if (cancelPreviousExport) {
      const cancelSpinner = ora("Checking for running bulk operations...").start();

      const currentOp = await bulkOps.getCurrentBulkOperation(from);

      if (currentOp && !["COMPLETED", "FAILED", "CANCELED", "EXPIRED"].includes(currentOp.status)) {
        cancelSpinner.text = `Canceling running bulk operation (${currentOp.id})...`;

        const cancelResult = await bulkOps.cancelBulkOperation(from, currentOp.id);

        if (cancelResult.success) {
          cancelSpinner.succeed(chalk.green(`Canceled bulk operation ${currentOp.id}`));
          console.log(chalk.gray("Waiting for cancellation to complete...\n"));
          await new Promise(resolve => setTimeout(resolve, 8000));
        } else {
          cancelSpinner.fail(chalk.red(`Failed to cancel bulk operation: ${cancelResult.error}`));
          process.exit(1);
        }
      } else {
        cancelSpinner.succeed(chalk.green("No running bulk operations found"));
      }
    }

    // Process each resource type in dependency order
    for (const resourceType of sortedResources) {
      console.log(chalk.bold.yellow(`\n📦 Processing: ${resourceType}`));

      if (resourceType === "products") {
        const handler = new ProductsResourceHandler(bulkOps, idMapper, transformer);

        if (dryRun) {
          console.log(chalk.yellow("🔍 Dry run mode: Validating products workflow"));
          // In dry run, just export and count
          const exported = await handler.export(from, { useCache: resume, forceExport });
          let count = 0;
          for await (const item of exported) {
            if (item["__typename"] === "Product") count++;
          }
          console.log(chalk.gray(`Would copy ${count} products to ${to}`));
        } else {
          await handler.copy(from, to, { useCache: resume, forceExport });
          // Save ID mappings after each resource
          await idMapper.save();
        }
      } else if (resourceType === "customers") {
        const handler = new CustomersResourceHandler(bulkOps, idMapper, transformer);

        if (dryRun) {
          console.log(chalk.yellow("🔍 Dry run mode: Validating customers workflow"));
          // In dry run, just export and count
          const exported = await handler.export(from, { useCache: resume, forceExport });
          let count = 0;
          for await (const item of exported) {
            if (item["__typename"] === "Customer") count++;
          }
          console.log(chalk.gray(`Would copy ${count} customers to ${to}`));
        } else {
          await handler.copy(from, to, { useCache: resume, forceExport });
          // Save ID mappings after each resource
          await idMapper.save();
        }
      } else if (resourceType === "orders") {
        const handler = new OrdersResourceHandler(bulkOps, idMapper);

        if (dryRun) {
          console.log(chalk.yellow("🔍 Dry run mode: Validating orders workflow"));
          // In dry run, just export and count
          const exported = await handler.export(from, { useCache: resume, forceExport });
          const counts = await handler.count(exported);
          console.log(chalk.gray(`Found ${counts.orders} orders and ${counts.draftOrders} draft orders`));
          console.log(chalk.gray(`Would create draft orders in ${to}`));
        } else {
          // Copy orders as draft orders
          await handler.copy(from, to, { useCache: resume, forceExport });
          // Save ID mappings after processing
          await idMapper.save();
        }
      } else {
        console.log(chalk.yellow(`⚠️  Resource type "${resourceType}" not yet implemented`));
      }
    }

    // Print statistics
    const stats = idMapper.getStats();
    console.log(chalk.bold.cyan("\n📊 Copy Statistics:"));
    console.log(chalk.gray(`Total resources copied: ${stats.total}`));
    for (const [type, count] of stats.byType.entries()) {
      console.log(chalk.gray(`  ${type}: ${count}`));
    }

    if (mappingsPath && stats.total > 0) {
      console.log(chalk.gray(`\nID mappings persisted at:`));
      console.log(chalk.gray(`  ${mappingsPath}`));
    }

    console.log(chalk.bold.green("\n✅ Store copy completed!\n"));
  });

// Command to list cached exports
program
  .command("list-exports")
  .description("List all cached export operations")
  .option("--shop <shop>", "Filter by shop domain")
  .action(async (options) => {
    const exportCache = new ExportCache();
    const cached = await exportCache.list(options.shop);

    if (cached.length === 0) {
      console.log(chalk.yellow("\nNo cached exports found.\n"));
      return;
    }

    console.log(chalk.bold.cyan("\n📦 Cached Exports\n"));

    for (const entry of cached) {
      const age = Math.floor((Date.now() - new Date(entry.exportedAt).getTime()) / (60 * 1000));
      console.log(chalk.bold(`${entry.shop} - ${entry.resourceType}`));
      console.log(chalk.gray(`  Exported: ${entry.exportedAt} (${age} minutes ago)`));
      console.log(chalk.gray(`  Objects: ${entry.objectCount}`));
      console.log(chalk.gray(`  Operation ID: ${entry.operationId}`));
      console.log(chalk.gray(`  Path: ${entry.jsonlPath}\n`));
    }

    console.log(chalk.gray(`Total cached exports: ${cached.length}\n`));
  });

program.parse();
