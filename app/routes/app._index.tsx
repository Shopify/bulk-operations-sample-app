import { useState, useEffect, useCallback, useRef } from "react";
import type { LoaderFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData } from "react-router";
import { data } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { getRunningBenchmark } from "../lib/benchmark-db.server";
import { BenchmarkForm } from "../components/BenchmarkForm";
import { BenchmarkProgress } from "../components/BenchmarkProgress";
import { BenchmarkResults } from "../components/BenchmarkResults";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  // Check if there's a benchmark currently running
  try {
    const running = await getRunningBenchmark();
    return data({ runningBenchmarkId: running?.id ?? null });
  } catch (error) {
    console.error("[loader] Failed to check running benchmarks:", error);
    return data({ runningBenchmarkId: null });
  }
};

type Phase = "config" | "running" | "complete" | "failed";

interface PollData {
  config: { productCount: number; variantsPerProduct: number };
  status?: string;
  startedAt: number;
  sync: {
    completed: number;
    total: number;
    errors: number;
    done: boolean;
    startedAt: number;
    finishedAt?: number;
    concurrency: number;
    avgConcurrency?: number;
    throttles: number;
  };
  bulk: {
    completed: number;
    total: number;
    status: string;
    done: boolean;
    startedAt: number;
    finishedAt?: number;
    error?: string;
    operations: Array<{
      index: number;
      operationId?: string;
      status: string;
      completed: number;
      total: number;
      startedAt: number;
      finishedAt?: number;
      error?: string;
    }>;
  };
  timeline: Array<{
    timestamp: number;
    syncCompleted: number;
    bulkCompleted: number;
    bulkOps?: number[];
  }>;
  done: boolean;
}

export default function Index() {
  const shopify = useAppBridge();
  const { runningBenchmarkId } = useLoaderData<typeof loader>();

  // Auto-resume if a benchmark is running
  const [phase, setPhase] = useState<Phase>(runningBenchmarkId ? "running" : "config");
  const [benchmarkId, setBenchmarkId] = useState<string | null>(runningBenchmarkId);
  const [isStarting, setIsStarting] = useState(false);
  const [pollData, setPollData] = useState<PollData | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [isCanceling, setIsCanceling] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  const startBenchmark = useCallback(
    async (productCount: number, variantsPerProduct: number) => {
      setIsStarting(true);
      setPollError(null);

      try {
        const formData = new FormData();
        formData.append("productCount", String(productCount));
        formData.append("variantsPerProduct", String(variantsPerProduct));

        const response = await fetch("/api/benchmark/start", {
          method: "POST",
          body: formData,
        });

        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("application/json")) {
          throw new Error(`Server returned non-JSON response (${response.status}). Try refreshing the page.`);
        }

        const result = await response.json();

        if (!response.ok || result.error) {
          throw new Error(result.error || `Failed to start benchmark: ${response.statusText}`);
        }

        setBenchmarkId(result.benchmarkId);
        setPhase("running");
      } catch (error) {
        setPollError(error instanceof Error ? error.message : "Failed to start benchmark");
        shopify.toast.show("Failed to start benchmark", { isError: true });
      } finally {
        setIsStarting(false);
      }
    },
    [shopify],
  );

  // Polling effect
  useEffect(() => {
    if (phase !== "running" || !benchmarkId) return;

    const poll = async () => {
      try {
        const response = await fetch(`/api/benchmark/poll?id=${benchmarkId}`);
        if (!response.ok) {
          if (response.status === 404) {
            setPollError("Benchmark expired or not found. The server may have restarted.");
            stopPolling();
            setPhase("config");
            return;
          }
          return;
        }

        const result: PollData = await response.json();
        setPollData(result);

        if (result.status === "failed") {
          stopPolling();
          setPhase("failed");
          shopify.toast.show("Benchmark failed", { isError: true });
          return;
        }

        if (result.done) {
          stopPolling();
          setPhase("complete");
          shopify.toast.show("Benchmark complete!");
        }
      } catch {
        // Transient network error — keep polling
      }
    };

    // Poll immediately, then every second
    poll();
    intervalRef.current = setInterval(poll, 1000);

    return stopPolling;
  }, [phase, benchmarkId, stopPolling, shopify]);

  const handleReset = useCallback(() => {
    stopPolling();
    setPhase("config");
    setBenchmarkId(null);
    setPollData(null);
    setPollError(null);
  }, [stopPolling]);

  return (
    <s-page heading="Bulk Operations Benchmark">
      {pollError && (
        <s-banner tone="critical" heading="Error" dismissible>
          {pollError}
        </s-banner>
      )}

      {phase === "config" && (
        <BenchmarkForm onSubmit={startBenchmark} isLoading={isStarting} />
      )}

      {phase === "running" && pollData && (
        <BenchmarkProgress
          data={pollData}
          isCanceling={isCanceling}
          isRefreshing={isRefreshing}
          onRefresh={async () => {
            if (!benchmarkId) return;
            setIsRefreshing(true);
            try {
              const formData = new FormData();
              formData.append("benchmarkId", benchmarkId);
              const resp = await fetch("/api/benchmark/refresh", { method: "POST", body: formData });
              const result = await resp.json();
              if (result.success) {
                shopify.toast.show(`Refreshed: ${result.nodesReturned} ops found`);
              } else {
                shopify.toast.show(result.error || "Refresh failed", { isError: true });
              }
            } catch {
              shopify.toast.show("Refresh failed", { isError: true });
            } finally {
              setIsRefreshing(false);
            }
          }}
          onCancel={async () => {
            if (!benchmarkId) return;
            setIsCanceling(true);
            try {
              const formData = new FormData();
              formData.append("benchmarkId", benchmarkId);
              await fetch("/api/benchmark/cancel", { method: "POST", body: formData });
              stopPolling();
              handleReset();
              shopify.toast.show("Benchmark canceled");
            } catch {
              shopify.toast.show("Failed to cancel", { isError: true });
            } finally {
              setIsCanceling(false);
            }
          }}
        />
      )}

      {phase === "running" && !pollData && (
        <s-section heading="Starting benchmark...">
          <s-stack direction="inline" gap="base" align-items="center">
            <s-spinner size="base" accessibility-label="Starting" />
            <s-text>Generating product data and initializing...</s-text>
          </s-stack>
        </s-section>
      )}

      {phase === "complete" && pollData && (
        <BenchmarkResults data={pollData} onReset={handleReset} />
      )}

      {phase === "failed" && pollData && (
        <>
          <s-banner tone="critical" heading="Benchmark failed">
            {pollData.bulk.error || "The benchmark was interrupted. The server may have restarted during execution."}
          </s-banner>
          {(pollData.sync.completed > 0 || pollData.bulk.completed > 0) && (
            <BenchmarkResults data={pollData} onReset={handleReset} />
          )}
          {pollData.sync.completed === 0 && pollData.bulk.completed === 0 && (
            <div style={{ marginTop: "16px" }}>
              <s-button variant="primary" onClick={handleReset}>
                Try Again
              </s-button>
            </div>
          )}
        </>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
