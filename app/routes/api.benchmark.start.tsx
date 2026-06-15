import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate, adminForBackgroundTask } from "../shopify.server";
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
  parseBulkMutationResult,
  runBootSweep,
  type BenchmarkType,
} from "../lib/benchmark.server";
import {
  createRunningBenchmark,
  completeBenchmark,
  failBenchmark,
  getRunningBenchmark,
  BenchmarkAlreadyRunningError,
} from "../lib/benchmark-db.server";
import { getCurrentNukeRun, runBenchmarkCleanup } from "../lib/cleanup.server";

function normalizeType(v: FormDataEntryValue | null): BenchmarkType {
  return v === "queries" ? "queries" : "mutations";
}

export const action = async ({ request }: ActionFunctionArgs) => {
  // `authenticate.admin(request)` is used purely for authorization — we
  // just want to confirm the caller is allowed and learn which shop to
  // run against. We deliberately do NOT hand its `admin` client to the
  // background task: that client is tied to the HTTP request's session
  // token, whose lifetime is scoped to the user's browser tab. Benchmarks
  // can run for hours and must keep working even if the user closes the
  // tab or the session token rotates.
  //
  // `adminForBackgroundTask(shop)` builds a fresh admin client off the
  // app's durable offline session (the one created at install) with
  // OAuth refresh_token handling built in. This is the only correct
  // surface for long-running server work.
  const { session } = await authenticate.admin(request);

  // Clear any `running` rows stranded from a previous process before
  // the guard below consults the DB — otherwise a restart-orphaned row
  // would falsely block the user from starting a new benchmark.
  await runBootSweep();

  // Benchmarks are store-wide, not user-scoped. A single shop can only run
  // one benchmark at a time — even if two Shopifolk happen to visit the
  // app in parallel, the second one's "Run" click must be rejected.
  // Check both DB persistence (the authoritative record) and in-memory
  // state (covers the split second after createRunningBenchmark inserts
  // the DB row but before the background runner starts).
  //
  // This also guards against an over-eager user double-clicking Run
  // before the UI has transitioned to the progress view — the first
  // request starts the run, the second finds the row and is rejected.
  const existingRun = await getRunningBenchmark();
  if (existingRun) {
    const kind = existingRun.type === "queries" ? "query" : "mutation";
    return data(
      {
        error:
          `A ${kind} test is already running on this store. ` +
          `Wait for it to finish (or cancel it from the running test ` +
          `view) before starting a new one.`,
        runningBenchmarkId: existingRun.id,
        runningBenchmarkType: existingRun.type,
      },
      { status: 409 },
    );
  }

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

  // Only build the background admin AFTER passing the guards. Building
  // it involves a session-storage read + potentially an OAuth refresh,
  // and we don't want to do that work just to return a 409.
  const backgroundAdmin = await adminForBackgroundTask(session.shop);

  const formData = await request.formData();
  const benchmarkType = normalizeType(formData.get("type"));

  // ---- Query benchmark path ---------------------------------------------
  if (benchmarkType === "queries") {
    const rawPageSize = parseInt(formData.get("queryPageSize") as string, 10) || 250;
    const queryPageSize = Math.min(250, Math.max(1, rawPageSize));
    const rawStart = formData.get("dateRangeStart");
    const rawEnd = formData.get("dateRangeEnd");
    const createdAtRange =
      typeof rawStart === "string" && rawStart.length > 0 &&
      typeof rawEnd === "string" && rawEnd.length > 0
        ? { start: rawStart, end: rawEnd }
        : undefined;
    const includeVariants = formData.get("includeVariants") !== "false";

    // Preflight: fetch products count so the UI can render a real progress
    // bar immediately. Scoped to the selected `created_at:` window (or all
    // products when no range is set). On failure we fall back to 0 and the
    // runner promotes `completed` into `total` as it discovers pages.
    const totalProducts = await fetchProductsCount(backgroundAdmin, createdAtRange);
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
    // Persist the query selections on the in-memory state so the poll
    // endpoint can surface them and the progress view can echo them back.
    benchmark.queryFilterRange = createdAtRange;
    benchmark.queryIncludeVariants = includeVariants;
    try {
      await createRunningBenchmark(benchmark);
    } catch (err) {
      // Lost the "I was first" race — another request slipped in between
      // our guard check and the transactional insert. Point the caller at
      // the run that did win so the UI can resume it.
      if (err instanceof BenchmarkAlreadyRunningError) {
        return data(
          {
            error:
              `A ${err.existing.type === "queries" ? "query" : "mutation"} ` +
              `test is already running on this store.`,
            runningBenchmarkId: err.existing.id,
            runningBenchmarkType: err.existing.type,
          },
          { status: 409 },
        );
      }
      throw err;
    }

    const runAll = async () => {
      try {
        // Submit the bulk query first and wait for Shopify to accept it.
        // Only then do we start the sync paginator — otherwise sync burns
        // through thousands of products during the cancel-existing-ops +
        // bulkOperationRunQuery round-trip and the UI shows a lopsided
        // "Sync 3000 products · Bulk PREPARING" race. Mirrors the mutation
        // path's prepare-then-reset-clocks-then-race flow.
        const ok = await prepareBulkQueryBenchmark(backgroundAdmin, benchmark.id, {
          createdAtRange,
          includeVariants,
        });
        if (!ok) {
          console.error("[bulk-query] Submission failed — running sync only");
          await runSyncQueryBenchmark(
            backgroundAdmin,
            benchmark.id,
            queryPageSize,
            { createdAtRange, includeVariants },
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
            runSyncQueryBenchmark(backgroundAdmin, benchmark.id, queryPageSize, {
              createdAtRange,
              includeVariants,
            }),
            runBulkQueryBenchmark(backgroundAdmin, benchmark.id),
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
    if (error instanceof BenchmarkAlreadyRunningError) {
      // Lost the "I was first" race — another request slipped in between
      // our guard check and the transactional insert. Let the UI resume
      // the winning run instead of showing an error.
      return data(
        {
          error:
            `A ${error.existing.type === "queries" ? "query" : "mutation"} ` +
            `test is already running on this store.`,
          runningBenchmarkId: error.existing.id,
          runningBenchmarkType: error.existing.type,
        },
        { status: 409 },
      );
    }
    console.error("[benchmark] Failed to initialize:", error);
    return data(
      { error: error instanceof Error ? error.message : "Failed to initialize test" },
      { status: 500 },
    );
  }

  const runAll = async () => {
    try {
      const ok = await prepareBulkBenchmark(backgroundAdmin, benchmark.id);
      if (!ok) {
        console.error("[bulk] Preparation failed — running sync only");
        await runSyncBenchmark(backgroundAdmin, benchmark.id, plan!);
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
        pollBulkBenchmarks(backgroundAdmin, benchmark.id),
        runSyncBenchmark(backgroundAdmin, benchmark.id, plan!),
      ]);

      const finalState = getBenchmark(benchmark.id);
      if (finalState && !finalState.saved) {
        const sampleMessages = new Set<string>(finalState.bulk.userErrorSamples);
        for (const op of finalState.bulk.operations) {
          if (op.status === "COMPLETED" && op.resultUrl && !op.idsExtracted) {
            const result = await parseBulkMutationResult(op.resultUrl);
            finalState.bulk.createdProductIds.push(...result.ids);
            finalState.bulk.userErrors += result.userErrorCount;
            // Bulk `completed` was set from rootObjectCount (lines processed)
            // — subtract the silently-rejected ones so it reflects rows that
            // actually produced a product.
            finalState.bulk.completed = Math.max(
              0,
              finalState.bulk.completed - result.userErrorCount,
            );
            op.completed = Math.max(0, op.completed - result.userErrorCount);
            for (const m of result.userErrorMessages) sampleMessages.add(m);
            op.idsExtracted = true;
          }
        }
        finalState.bulk.userErrorSamples = [...sampleMessages].slice(0, 5);

        await completeBenchmark(finalState);
        finalState.saved = true;
        console.log(
          `[benchmark] Saved ${benchmark.id} — captured ` +
          `${finalState.sync.createdProductIds.length} sync ids, ` +
          `${finalState.bulk.createdProductIds.length} bulk ids` +
          (finalState.bulk.userErrors > 0
            ? `, bulk userErrors=${finalState.bulk.userErrors}`
            : ""),
        );

        if (finalState.autoCleanup) {
          console.log(`[benchmark] Auto-cleanup enabled — scheduling cleanup for ${benchmark.id}`);
          runBenchmarkCleanup(backgroundAdmin, benchmark.id).catch((err) => {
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
