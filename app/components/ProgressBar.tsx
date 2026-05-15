import { formatElapsed } from "../lib/colors";

interface ProgressBarProps {
  label: string;
  completed: number;
  total: number;
  done: boolean;
  startedAt: number;
  finishedAt?: number;
  color: string;
  status?: string;
  errors?: number;
  /** Current parallel concurrency (sync only) */
  concurrency?: number;
  /** Number of throttle events (sync only) */
  throttles?: number;
  /** Points consumed against the rate-limit bucket (sync only) */
  pointsConsumed?: number;
  /** Observed restore rate in pts/sec (sync only) — what the bucket refills at */
  restoreRate?: number;
  /**
   * Observed average cost per request in points (sync only). Surfaced in
   * the UI so users can see *why* their rate might feel lower than
   * expected — a rich `productCreate` costs more than a plain one.
   */
  avgCost?: number;
  /**
   * Label for each object — defaults to "products". Query benchmarks show
   * "objects" since a paginated query returns products but bulk emits the
   * nested objects too.
   */
  unitLabel?: string;
  /**
   * Disable the CSS width transition. During live polling a 300ms ease
   * smooths between 2s-apart updates; during replay React is pushing
   * frame-by-frame (60fps) and the lagging transition hides the motion
   * — the bar only catches up to real values when updates stop at the
   * end. Pass `true` from replay mode to get truly frame-accurate
   * motion.
   */
  disableTransition?: boolean;
}

export function ProgressBar({
  label,
  completed,
  total,
  done,
  startedAt,
  finishedAt,
  color,
  status,
  errors,
  concurrency,
  throttles,
  pointsConsumed,
  restoreRate,
  avgCost,
  unitLabel = "products",
  disableTransition = false,
}: ProgressBarProps) {
  const percent = total > 0 ? Math.min(100, (completed / total) * 100) : 0;
  const elapsed = ((finishedAt || Date.now()) - startedAt) / 1000;
  const rate = elapsed > 0 ? completed / elapsed : 0;
  const remaining = total - completed;
  const etaSeconds = !done && rate > 0 && remaining > 0 ? remaining / rate : null;
  const ptsPerSec = pointsConsumed !== undefined && elapsed > 0
    ? pointsConsumed / elapsed
    : null;
  const budgetPercent = ptsPerSec !== null && restoreRate
    ? Math.min(100, Math.round((ptsPerSec / restoreRate) * 100))
    : null;

  return (
    <div style={{ marginBottom: "16px" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "8px",
        }}
      >
        <s-stack direction="inline" gap="base" align-items="center">
          <s-text type="strong">{label}</s-text>
          {done ? (
            <s-badge tone="success">Complete</s-badge>
          ) : (
            <s-badge tone="info">
              {status || "Running"}
            </s-badge>
          )}
          {errors ? <s-badge tone="critical">{errors} errors</s-badge> : null}
          {concurrency !== undefined && !done && (
            <s-badge>{concurrency} parallel</s-badge>
          )}
          {throttles ? <s-badge tone="warning">{throttles} throttled</s-badge> : null}
        </s-stack>
        <s-text color="subdued">
          {completed}/{total} {unitLabel} &middot; {rate.toFixed(1)}/sec
          {ptsPerSec !== null && (
            <>
              {" "}&middot; {Math.round(ptsPerSec).toLocaleString()} pts/sec
              {budgetPercent !== null && ` (${budgetPercent}% of cap`}
              {avgCost !== undefined && avgCost > 0 &&
                `, ≈${avgCost.toFixed(1)} pts/req`}
              {budgetPercent !== null && `)`}
            </>
          )}
          {" "}&middot; {formatElapsed(elapsed)}
          {etaSeconds !== null && (
            <> &middot; ETA ~{formatElapsed(etaSeconds)}</>
          )}
        </s-text>
      </div>
      <div
        style={{
          height: "8px",
          borderRadius: "4px",
          backgroundColor: "var(--p-color-bg-surface-secondary, #e4e5e7)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${percent}%`,
            backgroundColor: color,
            borderRadius: "4px",
            transition: disableTransition ? "none" : "width 0.3s ease",
          }}
        />
      </div>
    </div>
  );
}
