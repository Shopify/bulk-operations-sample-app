/**
 * Bulk operations orchestration for Shopify Admin GraphQL API
 * Main facade that composes specialized services for different operations
 */

import type {
  BulkOperation,
  BulkOperationResult,
  ResourceType,
} from "../../types/index.js";
import type { ShopifyAuth } from "../auth.js";
import type { ExportCache } from "../export-cache.js";
import { OperationManager } from "./operation-manager.js";
import { QueryRunner } from "./query-runner.js";
import { MutationRunner } from "./mutation-runner.js";
import { UploadService } from "./upload-service.js";

/**
 * Bulk operation manager for export (bulkOperationRunQuery) and import (bulkOperationRunMutation)
 *
 * This class serves as a facade that delegates to specialized services:
 * - OperationManager: Handles operation queries and cancellations
 * - QueryRunner: Runs bulk query operations (exports)
 * - MutationRunner: Runs bulk mutation operations (imports)
 * - UploadService: Manages staged uploads
 */
export class BulkOperationManager {
  private readonly operationManager: OperationManager;
  private readonly queryRunner: QueryRunner;
  private readonly mutationRunner: MutationRunner;
  private readonly uploadService: UploadService;

  constructor(
    private readonly auth: ShopifyAuth,
    private readonly exportCache?: ExportCache,
    private readonly debug: boolean = false,
    private readonly forceCanary: boolean = false
  ) {
    this.operationManager = new OperationManager(auth, forceCanary, debug);
    this.queryRunner = new QueryRunner(auth, exportCache, forceCanary, debug);
    this.mutationRunner = new MutationRunner(auth, forceCanary, debug);
    this.uploadService = new UploadService(auth, forceCanary, debug);
  }

  /**
   * Get the current bulk operation for a shop (if any)
   */
  async getCurrentBulkOperation(shop: string): Promise<BulkOperation | null> {
    return this.operationManager.getCurrentBulkOperation(shop);
  }

  /**
   * Get all running bulk operations (requires 2026-01 API version)
   * Includes CREATED, RUNNING, and CANCELING states
   */
  async getRunningBulkOperations(shop: string): Promise<Array<{ id: string; status: string; createdAt: string; objectCount: string }>> {
    return this.operationManager.getRunningBulkOperations(shop);
  }

  /**
   * Get a specific bulk operation by ID using bulkOperations connection
   */
  async getBulkOperationById(shop: string, operationId: string): Promise<BulkOperation | null> {
    return this.operationManager.getBulkOperationById(shop, operationId);
  }

  /**
   * Cancel all running bulk operations before starting a new benchmark
   */
  async cancelAllRunningOperations(shop: string): Promise<number> {
    return this.operationManager.cancelAllRunningOperations(shop);
  }

  /**
   * Cancel a running bulk operation
   */
  async cancelBulkOperation(shop: string, operationId: string): Promise<{ success: boolean; error?: string }> {
    return this.operationManager.cancelBulkOperation(shop, operationId);
  }

  /**
   * Run a bulk query operation to export data
   */
  async runBulkQuery(
    shop: string,
    query: string,
    options?: {
      resourceType?: ResourceType;
      groupObjects?: boolean;
      pollInterval?: number;
      onProgress?: (operation: BulkOperation) => void;
      useCache?: boolean; // Default: false (explicit opt-in)
      forceExport?: boolean; // Force fresh export, ignore cache
    }
  ): Promise<BulkOperationResult<AsyncIterable<Record<string, unknown>>>> {
    return this.queryRunner.runBulkQuery(shop, query, options);
  }

  /**
   * Run a bulk mutation operation to import data
   */
  async runBulkMutation(
    shop: string,
    mutation: string,
    data: AsyncIterable<Record<string, unknown>> | ReadonlyArray<Record<string, unknown>>,
    options?: {
      pollInterval?: number;
      onProgress?: (operation: BulkOperation) => void;
    }
  ): Promise<BulkOperationResult<BulkOperation>> {
    return this.mutationRunner.runBulkMutation(shop, mutation, data, options);
  }

  /**
   * Upload JSONL content to staged URL and return the resource URL
   * Used for bulk operations benchmarking
   */
  async uploadToStagedUrl(shop: string, jsonlContent: string): Promise<string> {
    return this.uploadService.uploadToStagedUrl(shop, jsonlContent);
  }

  /**
   * Start a bulk mutation without polling (for use with BulkQueueManager)
   * Returns the operation ID immediately
   *
   * @param shop - Shop domain
   * @param mutation - GraphQL mutation string
   * @param stagedUploadPath - Path from stagedUploadsCreate
   * @param bucketCount - Optional bucket count for speed optimization
   * @returns Operation ID
   */
  async startBulkMutation(
    shop: string,
    mutation: string,
    stagedUploadPath: string,
    bucketCount?: number
  ): Promise<string> {
    return this.mutationRunner.startBulkMutation(shop, mutation, stagedUploadPath, bucketCount);
  }

  /**
   * Get GraphQL client for regular API queries (not bulk operations)
   * Use this for targeted queries when you need specific resources by ID
   */
  async getGraphQLClient(shop: string) {
    return await this.auth.getGraphQLClient(shop, this.forceCanary);
  }
}
