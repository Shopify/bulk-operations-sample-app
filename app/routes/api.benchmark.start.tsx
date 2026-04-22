import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate, resilientAdminForShop } from "../shopify.server";
import {
  MAX_BULK_OPS,
  MAX_VARIANTS_PER_PRODUCT,
  VARIANTS_PER_PRODUCT_CHOICES,
  planBenchmarkChunks,
  recommendedOperationsCount,
} from "../lib/product-generator";
import {
  createBenchmark,
  getBenchmark,
  prepareBulkBenchmark,
  pollBulkBenchmarks,
  runSyncBenchmark,
  runSyncQueryBenchmark,
  runBulkQueryBenchmark,
  prepareBulkQueryBenchmark,
  fetchProductsCount,
  extractProductIdsFromBulkResultUrl,
  type BenchmarkType,
} from "../lib/benchmark.server";
import { createRunningBenchmark, completeBenchmark, failBenchmark } from "../lib/benchmark-db.server";
import { getCurrentNukeRun, runBenchmarkCleanup } from "../lib/cleanup.server";

function normalizeType(v: FormDataEntryValue | null): BenchmarkType {
  return v === "queries" ? "queries" : "mutations";
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);

  // Wrap the admin client so background tasks survive an offline access-
  // token rotation. Uses the fast path (the admin we already have) for
  // every call; only falls back to a fresh session-store lookup if we
  // ever see a `Missing access token` error.
  const resilientAdmin = resilientAdminForShop(session.shop, admin);

  // Block benchmark creation while a nuke is running.
  const activeNuke = await getCurrentNukeRun();
  if (activeNuke) {
    return data(
      {
        error:
          `A store-wide delete is running (status: ${activeNuke.status}). ` +
          `Wait for it to finish before starting a new benchmark.`,
      },
      { status: 409 },
    );
  }

  const formData = await request.formData();
  const benchmarkType = normalizeType(formData.get("type"));

  // ---- Query benchmark path ---------------------------------------------
  if (benchmarkType === "queries") {
    const rawPageSize = parseInt(formData.get("queryPageSize") as string, 10) || 250;
    const queryPageSize = Math.min(250, Math.max(1, rawPageSize));

    // Preflight: fetch total products count so the UI can render a real
    // progress bar immediately. If the call fails we fall back to 0 and
    // the runner promotes `completed` into `total` as it discovers pages.
    const totalProducts = await fetchProductsCount(admin);
    const benchmark = createBenchmark(
      {
        productCount: totalProducts,
        variantsPerProduct: 0,
        queryPageSize,
      },
      null,
      { type: "queries" },
    );
    // Query benchmarks don't write to the store, so productTag/autoCleanup
    // are irrelevant. Mark the bulk side as a single known op up front so
    // the UI can render progress immediately.
    benchmark.bulk.total = totalProducts;
    benchmark.sync.total = totalProducts;
    await createRunningBenchmark(benchmark);

    const runAll = async () => {
      try {
        // Submit the bulk query first and wait for Shopify to accept it.
        // Only then do we start the sync paginator — otherwise sync burns
        // through thousands of products during the cancel-existing-ops +
        // bulkOperationRunQuery round-trip and the UI shows a lopsided
        // "Sync 3000 products · Bulk PREPARING" race. Mirrors the mutation
        // path's prepare-then-reset-clocks-then-race flow.
        const ok = await prepareBulkQueryBenchmark(resilientAdmin, benchmark.id);
        if (!ok) {
          console.error("[bulk-query] Submission failed — running sync only");
          await runSyncQueryBenchmark(
            resilientAdmin,
            benchmark.id,
            queryPageSize,
          );
        } else {
          // Reset all clocks so the race starts now that bulk is running.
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

          await Promise.all([
            runSyncQueryBenchmark(resilientAdmin, benchmark.id, queryPageSize),
            runBulkQueryBenchmark(resilientAdmin, benchmark.id),
          ]);
        }

        const finalState = getBenchmark(benchmark.id);
        if (finalState && !finalState.saved) {
          await completeBenchmark(finalState);
          finalState.saved = true;
          console.log(
            `[benchmark] Query benchmark ${benchmark.id} saved. ` +
            `sync=${finalState.sync.completed} bulk=${finalState.bulk.completed}`,
          );
        }
      } catch (err) {
        console.error("[benchmark] Query fatal error:", err);
        try {
          await failBenchmark(benchmark.id, err instanceof Error ? err.message : String(err));
        } catch { /* best effort */ }
      }
    };

    runAll().catch((err: unknown) => {
      console.error("[benchmark error]", err);
      failBenchmark(benchmark.id, err instanceof Error ? err.message : String(err)).catch(() => {});
    });

    return data({ benchmarkId: benchmark.id, type: "queries" });
  }

  // ---- Mutation benchmark path (unchanged behaviour) --------------------
  const productCount = Math.max(1, parseInt(formData.get("productCount") as string, 10) || 25);
  const rawVariants = parseInt(formData.get("variantsPerProduct") as string, 10) || 1;
  const clampedVariants = Math.min(MAX_VARIANTS_PER_PRODUCT, Math.max(1, rawVariants));
  const variantsPerProduct = (VARIANTS_PER_PRODUCT_CHOICES as readonly number[]).includes(clampedVariants)
    ? clampedVariants
    : VARIANTS_PER_PRODUCT_CHOICES.reduce((best, n) =>
        Math.abs(n - clampedVariants) < Math.abs(best - clampedVariants) ? n : best,
      1 as number);

  const rawOperationsCount = parseInt(formData.get("operationsCount") as string, 10);
  const operationsCount = Number.isFinite(rawOperationsCount) && rawOperationsCount > 0
    ? Math.min(MAX_BULK_OPS, Math.max(1, rawOperationsCount))
    : recommendedOperationsCount(productCount);

  const autoCleanup = formData.get("autoCleanup") === "true";

  let benchmark;
  let plan;
  try {
    plan = planBenchmarkChunks(productCount, variantsPerProduct, operationsCount, undefined);
    benchmark = createBenchmark(
      { productCount, variantsPerProduct },
      plan,
      { autoCleanup, type: "mutations" },
    );
    plan.benchmarkTag = benchmark.productTag;
    benchmark.plan = plan;
    await createRunningBenchmark(benchmark);
  } catch (error) {
    console.error("[benchmark] Failed to initialize:", error);
    return data(
      { error: error instanceof Error ? error.message : "Failed to initialize benchmark" },
      { status: 500 },
    );
  }

  const runAll = async () => {
    try {
      const ok = await prepareBulkBenchmark(resilientAdmin, benchmark.id);
      if (!ok) {
        console.error("[bulk] Preparation failed — running sync only");
        await runSyncBenchmark(resilientAdmin, benchmark.id, plan!);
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
          if (op.operationId) op.startedAt = now;
        }
      }

      await Promise.all([
        pollBulkBenchmarks(resilientAdmin, benchmark.id),
        runSyncBenchmark(resilientAdmin, benchmark.id, plan!),
      ]);

      const finalState = getBenchmark(benchmark.id);
      if (finalState && !finalState.saved) {
        for (const op of finalState.bulk.operations) {
          if (op.status === "COMPLETED" && op.resultUrl && !op.idsExtracted) {
            const ids = await extractProductIdsFromBulkResultUrl(op.resultUrl);
            finalState.bulk.createdProductIds.push(...ids);
            op.idsExtracted = true;
          }
        }

        await completeBenchmark(finalState);
        finalState.saved = true;
        console.log(
          `[benchmark] Saved ${benchmark.id} — captured ` +
          `${finalState.sync.createdProductIds.length} sync ids, ` +
          `${finalState.bulk.createdProductIds.length} bulk ids`,
        );

        if (finalState.autoCleanup) {
          console.log(`[benchmark] Auto-cleanup enabled — scheduling cleanup for ${benchmark.id}`);
          runBenchmarkCleanup(resilientAdmin, benchmark.id).catch((err) => {
            console.error(`[benchmark] Auto-cleanup failed for ${benchmark.id}:`, err);
          });
        }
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

  return data({ benchmarkId: benchmark.id, type: "mutations" });
};
