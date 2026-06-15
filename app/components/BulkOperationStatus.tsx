import { useState, useEffect, useCallback, useRef } from "react";
import type { BulkOpInfo, BulkStatusResponse } from "../routes/api.bulk-status";

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELED", "EXPIRED"]);

function formatDuration(createdAt: string, completedAt: string | null): string {
  const start = new Date(createdAt).getTime();
  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  const ms = end - start;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remaining}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function formatTimeAgo(dateStr: string): string {
  const elapsed = Date.now() - new Date(dateStr).getTime();
  const seconds = Math.floor(elapsed / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function statusTone(status: string): string {
  switch (status) {
    case "RUNNING":
    case "CANCELING": return "info";
    case "COMPLETED": return "success";
    case "FAILED":
    case "CANCELED":
    case "EXPIRED": return "critical";
    case "CREATED": return "warning";
    default: return "info";
  }
}

export function BulkOperationStatus() {
  const [operations, setOperations] = useState<BulkOpInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [canceling, setCanceling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const response = await fetch("/api/bulk-status");
      if (!response.ok) return;
      const data: BulkStatusResponse = await response.json();
      setOperations(data.operations);
      setError(null);
    } catch {
      // Transient error — keep polling
    } finally {
      setLoading(false);
    }
  }, []);

  const stopPolling = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  // Poll on a 5s cadence as long as the component is mounted. We deliberately
  // don't stop when the current ops are all terminal — the page should also
  // surface ops that get created while it's open (e.g. a cleanup kicked off
  // from another tab or the Test History page).
  useEffect(() => {
    fetchStatus();
    intervalRef.current = setInterval(fetchStatus, 5000);
    return stopPolling;
  }, [fetchStatus, stopPolling]);

  const handleCancel = useCallback(async (operationId: string) => {
    setCanceling(operationId);
    setError(null);
    try {
      const formData = new FormData();
      formData.append("operationId", operationId);
      const response = await fetch("/api/bulk-status", {
        method: "POST",
        body: formData,
      });
      const result = await response.json();
      if (result.error) {
        setError(result.error);
      } else {
        await fetchStatus();
      }
    } catch {
      setError("Failed to cancel operation");
    } finally {
      setCanceling(null);
    }
  }, [fetchStatus]);

  if (loading) {
    // DIY CSS spinner — same pattern as NukeProgress + BenchmarkPreparing.
    // The Polaris `<s-spinner>` web component occasionally freezes
    // mid-animation when its host element re-renders (we poll every 5s),
    // making it look like the app is stuck. An inline keyframe-driven
    // <div> is immune to React-render interference.
    return (
      <s-section heading="Bulk Operations">
        <style>{`
          @keyframes bulk-status-spinner-rotate { to { transform: rotate(360deg); } }
          .bulk-status-spinner {
            width: 18px;
            height: 18px;
            border: 2px solid rgba(0, 0, 0, 0.15);
            border-top-color: rgb(46, 46, 46);
            border-radius: 50%;
            animation: bulk-status-spinner-rotate 0.8s linear infinite;
            flex-shrink: 0;
          }
        `}</style>
        <s-stack direction="inline" gap="base" align-items="center">
          <div className="bulk-status-spinner" role="progressbar" aria-label="Loading bulk operation status" />
          <s-text>Checking bulk operation status…</s-text>
        </s-stack>
      </s-section>
    );
  }

  return (
    <s-section heading="Bulk Operations">
      {error && (
        <s-banner tone="critical" dismissible>
          {error}
        </s-banner>
      )}

      {operations.length === 0 && (
        <s-box padding="base" background="subdued" border-radius="base">
          <s-text>No bulk operations found for this app.</s-text>
        </s-box>
      )}

      {operations.length > 0 && (
        <s-table variant="auto">
          <s-table-header-row>
            <s-table-header list-slot="primary">Operation</s-table-header>
            <s-table-header list-slot="labeled">Type</s-table-header>
            <s-table-header list-slot="labeled">Status</s-table-header>
            <s-table-header list-slot="labeled">Objects</s-table-header>
            <s-table-header list-slot="labeled">Size</s-table-header>
            <s-table-header list-slot="labeled">Duration</s-table-header>
            <s-table-header list-slot="labeled">Created</s-table-header>
            <s-table-header list-slot="labeled">Result</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {operations.map((op) => {
              const shortId = op.id.replace("gid://shopify/BulkOperation/", "#");
              const isActive = !TERMINAL_STATUSES.has(op.status);
              // op.type is the Shopify-side enum, e.g. "MUTATION" or "QUERY".
              // Display it as a compact badge so the user can tell the two
              // flavours of bulk op apart at a glance.
              const typeLabel = op.type === "MUTATION" ? "Mutation" : op.type === "QUERY" ? "Query" : op.type;
              return (
                <s-table-row key={op.id}>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200" align-items="center">
                      <s-text type="strong">{shortId}</s-text>
                      {op.source === "cleanup" && (
                        <s-badge tone="warning">Cleanup</s-badge>
                      )}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={(op.type === "MUTATION" ? "info" : "success") as any}>
                      {typeLabel}
                    </s-badge>
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={statusTone(op.status) as any}>{op.status}</s-badge>
                    {op.errorCode && (
                      <> <s-badge tone="critical">{op.errorCode}</s-badge></>
                    )}
                  </s-table-cell>
                  <s-table-cell>{op.rootObjectCount || op.objectCount || "0"}</s-table-cell>
                  <s-table-cell>{op.fileSize ? `${(parseInt(op.fileSize, 10) / 1024).toFixed(0)} KB` : "—"}</s-table-cell>
                  <s-table-cell>{formatDuration(op.createdAt, op.completedAt)}</s-table-cell>
                  <s-table-cell>{formatTimeAgo(op.createdAt)}</s-table-cell>
                  <s-table-cell>
                    {isActive ? (
                      // While the op is in flight there's no result to show,
                      // so this slot doubles as the Cancel control.
                      <s-button
                        variant="secondary"
                        tone="critical"
                        onClick={() => handleCancel(op.id)}
                        {...(canceling === op.id ? { loading: true } : {})}
                      >
                        Cancel
                      </s-button>
                    ) : op.url ? (
                      // COMPLETED ops get a signed URL to the full JSONL result.
                      <s-button
                        variant="secondary"
                        href={op.url}
                        target="_blank"
                        icon="download"
                      >
                        Download
                      </s-button>
                    ) : op.partialDataUrl ? (
                      // Failed/canceled ops may still have emitted some JSONL
                      // before they stopped — this is surfaced as partialDataUrl.
                      <s-button
                        variant="secondary"
                        href={op.partialDataUrl}
                        target="_blank"
                        icon="download"
                      >
                        Partial
                      </s-button>
                    ) : (
                      <s-text color="subdued">—</s-text>
                    )}
                  </s-table-cell>
                </s-table-row>
              );
            })}
          </s-table-body>
        </s-table>
      )}
    </s-section>
  );
}
