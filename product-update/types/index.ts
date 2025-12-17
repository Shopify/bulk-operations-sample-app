/**
 * Core type definitions for the Shopify store copy CLI
 */

import { z } from "zod";

/**
 * Supported Shopify resource types for copying
 */
export const ResourceTypeSchema = z.enum([
  "products",
  "customers",
  "orders",
  "discounts",
  "content",
]);

export type ResourceType = z.infer<typeof ResourceTypeSchema>;

/**
 * CLI arguments schema
 */
export const CliArgsSchema = z.object({
  from: z.string().describe("Source shop domain (e.g., 'shop-a.myshopify.com')"),
  to: z.string().describe("Destination shop domain (e.g., 'shop-b.myshopify.com')"),
  for: z
    .string()
    .describe("Comma-separated resource types to copy")
    .transform((val) => val.split(",").map((s) => s.trim())),
  dryRun: z.boolean().optional().default(false),
});

export type CliArgs = z.infer<typeof CliArgsSchema>;

/**
 * Bulk operation status from Shopify
 */
export const BulkOperationStatusSchema = z.enum([
  "CREATED",
  "RUNNING",
  "COMPLETED",
  "CANCELING",
  "CANCELED",
  "FAILED",
  "EXPIRED",
]);

export type BulkOperationStatus = z.infer<typeof BulkOperationStatusSchema>;

/**
 * Bulk operation types
 */
export const BulkOperationTypeSchema = z.enum(["QUERY", "MUTATION"]);

export type BulkOperationType = z.infer<typeof BulkOperationTypeSchema>;

/**
 * Bulk operation response from GraphQL
 */
export interface BulkOperation {
  readonly id: string;
  readonly status: BulkOperationStatus;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly objectCount: string;
  readonly fileSize: string | null;
  readonly url: string | null;
  readonly partialDataUrl: string | null;
}

/**
 * Discriminated union for operation state tracking
 */
export type OperationState =
  | { readonly type: "pending"; readonly operationId?: string }
  | { readonly type: "running"; readonly operationId: string; readonly progress: number }
  | { readonly type: "completed"; readonly operationId: string; readonly url: string }
  | {
      readonly type: "failed";
      readonly operationId: string;
      readonly errorCode: string;
      readonly errorMessage?: string;
    }
  | { readonly type: "canceled"; readonly operationId: string };

/**
 * Shop credentials configuration
 */
export interface ShopCredentials {
  readonly shop: string; // e.g., "shop-a.myshopify.com"
  readonly accessToken: string;
  readonly apiVersion?: string;
}

/**
 * ID mapping for source → destination translation
 */
export interface IdMapping {
  readonly sourceId: string; // GID from source shop
  readonly destinationId: string; // GID from destination shop
  readonly resourceType: string; // e.g., "Product", "Customer"
}

/**
 * Resource dependency definition
 */
export interface ResourceDependency {
  readonly resource: ResourceType;
  readonly dependsOn: readonly ResourceType[];
  readonly relatedResources: readonly string[]; // e.g., ["variants", "images", "inventory"]
}

/**
 * JSONL line type for bulk operations
 */
export type JsonlLine = Record<string, unknown>;

/**
 * Result of a bulk operation with type discrimination
 */
export type BulkOperationResult<T> =
  | { readonly success: true; readonly data: T; readonly url: string }
  | {
      readonly success: false;
      readonly error: string;
      readonly partialDataUrl?: string;
    };

/**
 * Configuration for resource export/import
 */
export interface ResourceConfig {
  readonly type: ResourceType;
  readonly exportQuery: string;
  readonly importMutation: string;
  readonly fieldMapping: readonly FieldMapping[];
  readonly dependencies: readonly ResourceType[];
}

/**
 * Field mapping for query response → mutation input transformation
 */
export interface FieldMapping {
  readonly from: string; // Path in query response (e.g., "product.variants.edges")
  readonly to: string; // Path in mutation input (e.g., "variants")
  readonly transform?: (value: unknown) => unknown;
  readonly required: boolean;
}

/**
 * Progress tracking for multi-resource copy operation
 */
export interface CopyProgress {
  readonly resourceType: ResourceType;
  readonly stage: "export" | "transform" | "import";
  readonly current: number;
  readonly total: number;
  readonly status: OperationState;
}

/**
 * Comprehensive error types for the operation
 */
export type StoreCopyError =
  | { readonly type: "auth"; readonly shop: string; readonly message: string }
  | { readonly type: "schema"; readonly message: string }
  | { readonly type: "bulk_operation"; readonly operation: BulkOperation; readonly message: string }
  | { readonly type: "transformation"; readonly resourceType: ResourceType; readonly message: string }
  | { readonly type: "validation"; readonly field: string; readonly message: string }
  | { readonly type: "network"; readonly message: string; readonly retryable: boolean };
