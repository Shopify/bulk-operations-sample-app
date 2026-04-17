import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { generateBenchmarkData } from "../lib/product-generator";
import {
  createBenchmark,
  getBenchmark,
  submitBulkBenchmarks,
  pollBulkBenchmarks,
  runSyncBenchmark,
} from "../lib/benchmark.server";
import { createRunningBenchmark, completeBenchmark, failBenchmark } from "../lib/benchmark-db.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const formData = await request.formData();
  const productCount = Math.max(1, parseInt(formData.get("productCount") as string, 10) || 25);
  const variantsPerProduct = Math.min(5, Math.max(1, parseInt(formData.get("variantsPerProduct") as string, 10) || 1));

  let products, jsonlChunks, benchmark;
  try {
    const generated = generateBenchmarkData(productCount, variantsPerProduct);
    products = generated.products;
    jsonlChunks = generated.jsonlChunks;
    benchmark = createBenchmark({ productCount, variantsPerProduct });
    await createRunningBenchmark(benchmark);
  } catch (error) {
    console.error("[benchmark] Failed to initialize:", error);
    return data(
      { error: error instanceof Error ? error.message : "Failed to initialize benchmark" },
      { status: 500 },
    );
  }

  // Each chunk has ceil(productCount / numChunks) products
  const numChunks = jsonlChunks.length;
  const chunkSize = Math.ceil(productCount / numChunks);
  const chunkSizes = jsonlChunks.map((_, i) => {
    const start = i * chunkSize;
    return Math.min(chunkSize, productCount - start);
  });

  // Fire everything in the background — return immediately so the UI isn't blocked.
  const runAll = async () => {
    try {
      const ok = await submitBulkBenchmarks(admin, benchmark.id, jsonlChunks, chunkSizes);
      if (!ok) {
        console.error("[bulk] All operations failed to submit");
        await runSyncBenchmark(admin, benchmark.id, products);
        const state = getBenchmark(benchmark.id);
        if (state && !state.saved) {
          await completeBenchmark(state);
          state.saved = true;
        }
        return;
      }

      // Reset ALL clocks — the race starts now that bulk is running.
      const state = getBenchmark(benchmark.id);
      if (state) {
        const now = Date.now();
        state.startedAt = now;
        state.sync.startedAt = now;
        state.bulk.startedAt = now;
        for (const op of state.bulk.operations) {
          op.startedAt = now;
        }
      }

      // Fire sync and bulk poll concurrently. Wait for both to finish, then save.
      await Promise.all([
        pollBulkBenchmarks(admin, benchmark.id),
        runSyncBenchmark(admin, benchmark.id, products),
      ]);

      const finalState = getBenchmark(benchmark.id);
      if (finalState && !finalState.saved) {
        await completeBenchmark(finalState);
        finalState.saved = true;
        console.log(`[benchmark] Saved completed benchmark ${benchmark.id}`);
      }
    } catch (err) {
      console.error("[benchmark] Fatal error:", err);
      try {
        await failBenchmark(benchmark.id, err instanceof Error ? err.message : String(err));
      } catch { /* best effort */ }
    }
  };

  runAll().catch((err: unknown) => {
    console.error("[benchmark error]", err);
    failBenchmark(benchmark.id, err instanceof Error ? err.message : String(err)).catch(() => {});
  });

  return data({ benchmarkId: benchmark.id });
};
