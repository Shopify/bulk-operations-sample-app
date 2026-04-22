import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import {
  BULK_OPERATIONS_LIST,
  BULK_OPERATION_CANCEL,
} from "../lib/graphql/mutations";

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
}

export interface BulkStatusResponse {
  operations: BulkOpInfo[];
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  try {
    const response = await admin.graphql(BULK_OPERATIONS_LIST);
    const json: any = await response.json();
    const nodes: BulkOpInfo[] = json?.data?.bulkOperations?.nodes ?? [];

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
