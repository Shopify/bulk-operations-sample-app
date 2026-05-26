import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import {
  BULK_OPERATIONS_LIST,
  BULK_OPERATION_CANCEL,
} from "../lib/graphql/mutations";
import prisma from "../db.server";

/** Source tag we attach to ops we recognize from the local DB. */
export type BulkOpSource = "cleanup";

export interface BulkOpInfo {
  id: string;
  status: string;
  type: string;
  errorCode: string | null;
  objectCount: string;
  rootObjectCount: string;
  fileSize: string | null;
  /** Signed URL to the full JSONL result — only set when COMPLETED. */
  url: string | null;
  /**
   * Signed URL to a partial JSONL result — populated when an operation
   * FAILED / CANCELED / EXPIRED but produced some output before it stopped.
   * Useful for debugging why a bulk op died.
   */
  partialDataUrl: string | null;
  createdAt: string;
  completedAt: string | null;
  /**
   * Origin tag for this op, derived by cross-referencing the operationId
   * against the local DB. `cleanup` covers both phases of the Danger-zone
   * delete (bulk query for matching products + bulk delete) and per-row
   * cleanup deletes from the Test History page. Undefined for anything
   * the app didn't kick off (incl. test bulk creates, which already carry
   * the Type=MUTATION/QUERY badge from Shopify and don't need a second
   * label).
   */
  source?: BulkOpSource;
}

export interface BulkStatusResponse {
  operations: BulkOpInfo[];
}

/**
 * Build a `bulkOperationId → source` map by reading the local DB rows that
 * captured op ids when the cleanup flows started those ops. Keeps the
 * lookup O(1) inside the rendering loop and avoids loading large columns
 * (e.g. `bulkOperations` JSON) when we only need a few ids.
 */
async function loadCleanupOpIds(): Promise<Map<string, BulkOpSource>> {
  const labels = new Map<string, BulkOpSource>();
  try {
    const [nukes, benches] = await Promise.all([
      prisma.nukeRun.findMany({
        select: { queryOperationId: true, deleteOperationId: true },
      }),
      prisma.benchmark.findMany({
        where: { cleanupOperationId: { not: null } },
        select: { cleanupOperationId: true },
      }),
    ]);
    for (const n of nukes) {
      if (n.queryOperationId) labels.set(n.queryOperationId, "cleanup");
      // The nuke's deleteOperationId column used to comma-join multiple
      // chunk ids when cleanup ran concurrent bulk deletes. The current
      // runner only writes a single id, but be defensive against old rows.
      if (n.deleteOperationId) {
        for (const id of n.deleteOperationId.split(",")) {
          const trimmed = id.trim();
          if (trimmed) labels.set(trimmed, "cleanup");
        }
      }
    }
    for (const b of benches) {
      if (b.cleanupOperationId) labels.set(b.cleanupOperationId, "cleanup");
    }
  } catch (err) {
    console.warn("[bulk-status] Failed to load cleanup op ids:", err);
  }
  return labels;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  try {
    const [response, labels] = await Promise.all([
      admin.graphql(BULK_OPERATIONS_LIST),
      loadCleanupOpIds(),
    ]);
    const json: any = await response.json();
    const rawNodes: BulkOpInfo[] = json?.data?.bulkOperations?.nodes ?? [];

    const nodes: BulkOpInfo[] = rawNodes.map((op) => {
      const source = labels.get(op.id);
      return source ? { ...op, source } : op;
    });

    // Sort newest first — API sort can be unreliable with query filters
    nodes.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return data<BulkStatusResponse>({ operations: nodes });
  } catch (error) {
    console.error("[bulk-status] Failed to fetch:", error);
    return data<BulkStatusResponse>({ operations: [] });
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const operationId = formData.get("operationId") as string;

  if (!operationId) {
    return data({ error: "Missing operationId" }, { status: 400 });
  }

  try {
    const response = await admin.graphql(BULK_OPERATION_CANCEL, {
      variables: { id: operationId },
    });
    const json: any = await response.json();
    const result = json?.data?.bulkOperationCancel;
    const errors = result?.userErrors;

    if (errors?.length > 0) {
      return data({ error: errors.map((e: any) => e.message).join(", ") }, { status: 400 });
    }

    return data({ success: true, status: result?.bulkOperation?.status });
  } catch (error) {
    console.error("[bulk-status] Cancel failed:", error);
    return data({ error: "Failed to cancel operation" }, { status: 500 });
  }
};
