import type { LoaderFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { getRunningBenchmark } from "../lib/benchmark-db.server";
import { runBootSweep } from "../lib/benchmark.server";
import { getCurrentNukeRun } from "../lib/cleanup.server";

/**
 * Landing page: the app's "home". Describes what the two benchmarks are and
 * what you'll learn from each, then kicks you into either flow.
 *
 * We check for a running benchmark / nuke here so the landing page can nudge
 * users back into the in-progress job instead of silently letting them start
 * a second one.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  // Clear any rows still marked `running` from a previous process. Without
  // this, a benchmark that was mid-flight when the server restarted would
  // stay in `running` forever — blocking new runs (via the single-run
  // guard) and showing a stale "resume" banner on this landing page.
  await runBootSweep();

  try {
    const [running, activeNuke] = await Promise.all([
      getRunningBenchmark(),
      getCurrentNukeRun(),
    ]);
    return data({
      runningBenchmarkId: running?.id ?? null,
      runningBenchmarkType: running?.type ?? null,
      nukeStatus: activeNuke?.status ?? null,
    });
  } catch (error) {
    console.error("[loader] Failed to check running jobs:", error);
    return data({
      runningBenchmarkId: null,
      runningBenchmarkType: null,
      nukeStatus: null,
    });
  }
};

function BenchmarkCard({
  tone,
  badge,
  heading,
  description,
  bullets,
  ctaHref,
  ctaLabel,
  disabled,
  disabledReason,
  resumeHref,
  resumeLabel,
}: {
  tone: "info" | "success";
  badge: string;
  heading: string;
  description: string;
  bullets: string[];
  ctaHref: string;
  ctaLabel: string;
  /** When true, the primary CTA is greyed out and doesn't link anywhere. */
  disabled?: boolean;
  /** Short explanation shown in place of the CTA when disabled. */
  disabledReason?: string;
  /** If set, a secondary CTA is added (e.g. "View progress" for an in-flight run). */
  resumeHref?: string;
  resumeLabel?: string;
}) {
  return (
    <s-box padding="large-100" background="subdued" border-radius="large-100">
      <s-stack direction="block" gap="base">
        <s-stack direction="inline" gap="small-200" align-items="center">
          <s-badge tone={tone}>{badge}</s-badge>
          <s-heading>{heading}</s-heading>
        </s-stack>
        <s-paragraph>{description}</s-paragraph>
        <s-stack direction="block" gap="small-100">
          {bullets.map((b, i) => (
            <s-text key={i} color="subdued">
              • {b}
            </s-text>
          ))}
        </s-stack>
        <s-stack direction="inline" gap="base" align-items="center">
          {disabled ? (
            <s-button variant="primary" disabled>
              {ctaLabel}
            </s-button>
          ) : (
            <s-button variant="primary" href={ctaHref}>
              {ctaLabel}
            </s-button>
          )}
          {resumeHref && resumeLabel && (
            <s-button variant="secondary" href={resumeHref}>
              {resumeLabel}
            </s-button>
          )}
        </s-stack>
        {disabled && disabledReason && (
          <s-text color="subdued">{disabledReason}</s-text>
        )}
      </s-stack>
    </s-box>
  );
}

export default function Landing() {
  const { runningBenchmarkId, runningBenchmarkType, nukeStatus } =
    useLoaderData<typeof loader>();

  const hasRunning = runningBenchmarkId !== null;
  const runningLabel = runningBenchmarkType === "queries" ? "query" : "mutation";
  const nukeActive = nukeStatus !== null;
  const anyActive = hasRunning || nukeActive;

  // Disable CTAs when anything blocks a new run. If a benchmark is already
  // in progress, surface a "View progress" button on the matching card so
  // the user has a clear path forward without leaving the landing page.
  const mutationDisabled = anyActive;
  const queryDisabled = anyActive;
  const mutationDisabledReason = nukeActive
    ? "A store-wide delete is in progress."
    : hasRunning
      ? `A ${runningLabel} benchmark is already running.`
      : undefined;
  const queryDisabledReason = mutationDisabledReason;
  const mutationResumeHref = hasRunning && runningBenchmarkType === "mutations"
    ? "/app/run?type=mutations"
    : undefined;
  const queryResumeHref = hasRunning && runningBenchmarkType === "queries"
    ? "/app/run?type=queries"
    : undefined;

  return (
    <s-page heading="Bulk Operations Benchmark">
      {hasRunning && (
        <s-banner tone="info" heading="A benchmark is already running">
          <s-paragraph>
            Jump back into the in-progress {runningLabel} benchmark — you can't
            start another while one is active.
          </s-paragraph>
          <div style={{ marginTop: "8px" }}>
            <s-button
              variant="primary"
              href={`/app/run?type=${runningBenchmarkType ?? "mutations"}`}
            >
              View progress
            </s-button>
          </div>
        </s-banner>
      )}

      {nukeActive && (
        <s-banner tone="warning" heading="Store-wide delete in progress">
          <s-paragraph>
            A delete-all-products job is currently running. Benchmarks are
            disabled until it finishes — they'd fight over the same rate-limit
            bucket and produce misleading numbers.
          </s-paragraph>
          <div style={{ marginTop: "8px" }}>
            <s-button variant="tertiary" href="/app/benchmarks">
              See status
            </s-button>
          </div>
        </s-banner>
      )}

      <s-section heading="Compare Shopify's two high-volume APIs, head-to-head">
        <s-paragraph>
          The Admin GraphQL API gives you two ways to move a lot of data at
          once: hammer it with <s-text type="strong">parallel requests</s-text>{" "}
          against the standard rate limit, or hand off the whole job to{" "}
          <s-text type="strong">Bulk Operations</s-text> and let Shopify chew
          through it server-side. Both have trade-offs.
        </s-paragraph>
        <s-paragraph>
          This app runs both approaches against your real store, side by side,
          with live progress and per-request telemetry — so you can see
          exactly when each wins, how rate limits shape the sync path, and
          how bulk scales (or doesn't) with payload size.
        </s-paragraph>
      </s-section>

      <s-section heading="Pick a benchmark">
        <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 380px", minWidth: "340px" }}>
            <BenchmarkCard
              tone="info"
              badge="Write"
              heading="Bulk Mutations"
              description={
                "Race productCreate against itself: parallel sync calls vs. a bulk mutation " +
                "from a staged JSONL upload. We generate realistic products — full descriptions, " +
                "SEO, tags, metafields, and up to 100 variants each — and time how long each path " +
                "takes to land them in the store."
              }
              bullets={[
                "Scales to 500,000+ products with automatic 100 MB file chunking",
                "Runs up to 5 concurrent bulk ops; queues the rest automatically",
                "Sync path uses adaptive concurrency against the 1,000-point burst bucket",
                "Auto-cleanup option: deletes every product created when the run ends",
              ]}
              ctaHref="/app/run?type=mutations"
              ctaLabel="Run Mutation Benchmark"
              disabled={mutationDisabled}
              disabledReason={mutationDisabledReason}
              resumeHref={mutationResumeHref}
              resumeLabel={mutationResumeHref ? "View progress" : undefined}
            />
          </div>
          <div style={{ flex: "1 1 380px", minWidth: "340px" }}>
            <BenchmarkCard
              tone="success"
              badge="Read"
              heading="Bulk Queries"
              description={
                "Export every product in your store with the full field selection — description, " +
                "SEO, tags, variants, metafields, media. Sync paginates through the products " +
                "connection; bulk hands Shopify a single query and streams the JSONL. Which " +
                "finishes first depends on how rich your catalog is."
              }
              bullets={[
                "Paginated query uses the same rich fields as the bulk export",
                "Rate controller aims at full point budget per second, not request count",
                "Bulk query streams JSONL to a URL; we measure time to first byte + download",
                "No data is written back to the store — purely a read workload",
              ]}
              ctaHref="/app/run?type=queries"
              ctaLabel="Run Query Benchmark"
              disabled={queryDisabled}
              disabledReason={queryDisabledReason}
              resumeHref={queryResumeHref}
              resumeLabel={queryResumeHref ? "View progress" : undefined}
            />
          </div>
        </div>
      </s-section>

      <s-section heading="What you'll see">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            <s-text type="strong">Live progress</s-text> for both paths —
            objects/sec, points/sec, per-operation breakdown. A segmented
            progress bar shows how each of the bulk operations is moving, and a
            timeline chart overlays sync vs. bulk over the run.
          </s-paragraph>
          <s-paragraph>
            <s-text type="strong">Rate-limit telemetry</s-text> — we show the
            adaptive concurrency, observed query cost, and how much of the
            refill bucket we're actually using. Useful for tuning your own
            integrations that hit the same limits.
          </s-paragraph>
          <s-paragraph>
            <s-text type="strong">History</s-text> — every run is persisted, so
            you can compare how a 25-variant catalog exports differently from
            a 100-variant catalog, or how sync scales as total product count
            grows.
          </s-paragraph>
          <div style={{ marginTop: "8px" }}>
            <s-button variant="tertiary" href="/app/benchmarks">
              View benchmark history
            </s-button>
          </div>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
