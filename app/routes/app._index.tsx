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
  tagline,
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
  tagline: string;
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
        <s-paragraph>{tagline}</s-paragraph>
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

      <s-section>
        <s-stack direction="block" gap="small-100">
          <s-heading>Sync vs. Bulk, on your store.</s-heading>
          <s-paragraph>
            See which Admin GraphQL approach moves your data faster — parallel
            requests against the rate limit, or a single Bulk Operation. Pick
            a benchmark to start.
          </s-paragraph>
        </s-stack>
      </s-section>

      <s-section>
        <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 380px", minWidth: "340px" }}>
            <BenchmarkCard
              tone="info"
              badge="Write"
              heading="Bulk Mutations"
              tagline="Create products at scale. Race parallel productCreate calls against a single bulk mutation."
              ctaHref="/app/run?type=mutations"
              ctaLabel="Run mutation benchmark"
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
              tagline="Export your full catalog. Compare paginated reads against a streamed bulk export."
              ctaHref="/app/run?type=queries"
              ctaLabel="Run query benchmark"
              disabled={queryDisabled}
              disabledReason={queryDisabledReason}
              resumeHref={queryResumeHref}
              resumeLabel={queryResumeHref ? "View progress" : undefined}
            />
          </div>
        </div>
      </s-section>

      <s-section>
        <s-stack direction="inline" gap="base" align-items="center">
          <s-text color="subdued">
            Already run some benchmarks?
          </s-text>
          <s-button variant="tertiary" href="/app/benchmarks">
            View history
          </s-button>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
