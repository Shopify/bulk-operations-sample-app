import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BenchmarkResultsData } from "./BenchmarkResults";
import { BenchmarkProgress } from "./BenchmarkProgress";

interface BenchmarkReplayProps {
  data: BenchmarkResultsData;
  /** Fired when the user closes replay mode. */
  onExit?: () => void;
}

/** Target replay duration in seconds — the whole run compressed into this. */
const DEFAULT_TARGET_SECONDS = 10;

/**
 * Replay a finished benchmark compressed into ~10 seconds of wall time.
 *
 * We walk virtual time at `realDuration / targetSeconds` speed, and at
 * each animation frame we synthesize a fake "live" BenchmarkData — with
 * `startedAt`, `finishedAt`, `completed` counts, and per-op state — then
 * hand it to the same `BenchmarkProgress` component that renders the
 * real live view. That way the replay gets all the same per-op cards,
 * chart, and point-budget telemetry for free.
 *
 * Progress-bar counts are driven off the wall-clock fraction of each
 * path's active window (`virtualMs / duration`), eased with a mild
 * smoothstep. That gives smooth, predictable motion regardless of the
 * recorded sample density. Per-op status (QUEUED / RUNNING / COMPLETED
 * / FAILED) is derived from each op's real `startedAt` + `finishedAt`
 * relative to `virtualMs`, so the Active / Done sections reshuffle over
 * the replay. The chart is sourced from real recorded samples truncated
 * to `virtualMs` — that's where actual throughput variance lives, while
 * the bars are an idealized summary.
 */
export function BenchmarkReplay({ data, onExit }: BenchmarkReplayProps) {
  const realDurationMs = useMemo(() => {
    const syncEnd = data.sync.finishedAt
      ? data.sync.finishedAt - data.sync.startedAt
      : 0;
    const bulkEnd = data.bulk.finishedAt
      ? data.bulk.finishedAt - data.bulk.startedAt
      : 0;
    // Timeline timestamps are measured from `data.startedAt`; the last point
    // is the most reliable "how long did this actually run" signal.
    const lastTimelinePoint =
      data.timeline.length > 0
        ? data.timeline[data.timeline.length - 1]!.timestamp
        : 0;
    return Math.max(syncEnd, bulkEnd, lastTimelinePoint, 1);
  }, [data]);

  const [targetSeconds, setTargetSeconds] = useState(DEFAULT_TARGET_SECONDS);
  const [playing, setPlaying] = useState(true);
  // Virtual benchmark time in ms (0 → realDurationMs). Drives everything.
  const [virtualMs, setVirtualMs] = useState(0);

  // Rate at which virtualMs advances per real ms (e.g. 60s run / 10s target
  // = 6x speed). Recomputed whenever either changes.
  const speed = useMemo(() => {
    return realDurationMs / (targetSeconds * 1000);
  }, [realDurationMs, targetSeconds]);

  // RAF loop that advances virtualMs by real-time delta × speed.
  const rafRef = useRef<number | null>(null);
  const lastTickRef = useRef<number | null>(null);

  useEffect(() => {
    if (!playing) {
      lastTickRef.current = null;
      return;
    }
    const tick = (nowMs: number) => {
      const last = lastTickRef.current ?? nowMs;
      const dtMs = nowMs - last;
      lastTickRef.current = nowMs;
      setVirtualMs((prev) => {
        const next = prev + dtMs * speed;
        if (next >= realDurationMs) {
          setPlaying(false);
          return realDurationMs;
        }
        return next;
      });
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      lastTickRef.current = null;
    };
  }, [playing, realDurationMs, speed]);

  // Build a synthetic `BenchmarkData` from the timeline interpolated at
  // `virtualMs`. React re-renders every ~16ms because `virtualMs` changes,
  // which flows through BenchmarkProgress.
  const synthesized = useMemo(
    () => synthesizeAt(data, virtualMs),
    [data, virtualMs],
  );

  const handleRestart = useCallback(() => {
    setVirtualMs(0);
    setPlaying(true);
  }, []);

  const handleScrub = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const pct = parseInt(e.target.value, 10) / 1000;
      setPlaying(false);
      setVirtualMs(pct * realDurationMs);
    },
    [realDurationMs],
  );

  const elapsedDisplay = formatReplayClock(virtualMs);
  const totalDisplay = formatReplayClock(realDurationMs);
  const scrubPercent = realDurationMs > 0
    ? (virtualMs / realDurationMs) * 1000
    : 0;

  return (
    <>
      <s-section heading="Replay">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Watching <s-text type="strong">{totalDisplay}</s-text> of real
            benchmark activity compressed into{" "}
            <s-text type="strong">~{targetSeconds}s</s-text>{" "}
            (<s-text type="strong">{speed.toFixed(1)}x</s-text> speed). The
            chart below shows the real recorded throughput; the progress
            bars are an eased summary of each API's progress.
          </s-paragraph>

          <s-stack direction="inline" gap="base" align-items="center">
            <s-button
              variant="primary"
              onClick={() =>
                playing
                  ? setPlaying(false)
                  : virtualMs >= realDurationMs
                    ? handleRestart()
                    : setPlaying(true)
              }
              icon={playing ? "pause-circle" : "play-circle"}
            >
              {playing ? "Pause" : virtualMs >= realDurationMs ? "Replay" : "Play"}
            </s-button>
            <s-button variant="secondary" onClick={handleRestart} icon="replay">
              Restart
            </s-button>
            <div style={{ flex: 1, minWidth: 0 }}>
              <input
                type="range"
                min={0}
                max={1000}
                step={1}
                value={scrubPercent}
                onChange={handleScrub}
                style={{ width: "100%" }}
                aria-label="Replay position"
              />
              <s-text color="subdued">
                {elapsedDisplay} / {totalDisplay} real time
              </s-text>
            </div>
            <s-select
              label="Compress to"
              labelAccessibilityVisibility="exclusive"
              value={String(targetSeconds)}
              onInput={(e: any) => {
                const val = parseInt(e.target?.value, 10);
                if (!isNaN(val)) setTargetSeconds(val);
              }}
            >
              <s-option value="5">5s replay</s-option>
              <s-option value="10">10s replay</s-option>
              <s-option value="20">20s replay</s-option>
              <s-option value="30">30s replay</s-option>
            </s-select>
            {onExit && (
              <s-button variant="tertiary" onClick={onExit} icon="x">
                Exit replay
              </s-button>
            )}
          </s-stack>
        </s-stack>
      </s-section>

      {/* Replay pushes 60fps updates; the default 300ms CSS transitions
          on the width of each bar would continually restart and lag
          behind reality, making the bars look motionless until updates
          stopped at the end. Disable transitions so each frame paints
          the real synthesized width instantly. */}
      <BenchmarkProgress data={synthesized as any} disableTransitions />
    </>
  );
}

function formatReplayClock(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s.toString().padStart(2, "0")}s`;
}

/**
 * Ease-in-out S-curve. Real benchmarks ramp up (initial throttle /
 * warm-up) and ramp down (final throttle / small final chunks) rather
 * than running at a constant rate. A pure linear bar feels mechanical;
 * this gives the replay a subtle natural-feeling shape while keeping
 * the overall duration exactly right.
 *
 * Kept very mild so we're still "approximately linear" — nobody should
 * mistake this for real measured progress, but it looks more honest
 * than a perfectly uniform slide.
 */
function easeProgress(frac: number): number {
  const t = Math.min(1, Math.max(0, frac));
  // 3t² - 2t³ (smoothstep). Tiny S-curve. f(0)=0, f(1)=1, f(.5)=.5.
  return t * t * (3 - 2 * t);
}

/**
 * Build a synthetic `BenchmarkData` object anchored at `virtualMs` that the
 * existing `BenchmarkProgress` can render without knowing it's a replay.
 *
 * We shift every timestamp so the replay's synthetic "now" always equals
 * `anchorNow` (Date.now()): that way `formatElapsed`, per-op duration,
 * and the chart's x-axis all compute relative durations correctly.
 */
function synthesizeAt(
  data: BenchmarkResultsData,
  virtualMs: number,
): BenchmarkResultsData {
  const anchorNow = Date.now();

  // The replay is purely a time-based animation: at `virtualMs`, each
  // path shows the fraction of its final count proportional to how far
  // through ITS OWN active window we are. This ignores the recorded
  // timeline entirely for the progress bar, because recorded samples
  // vary wildly in fidelity between run shapes (bulk query reports
  // `rootObjectCount=0` until terminal on some Shopify versions; sync
  // pushes per-page so is dense; etc.). Driving off clean wall-clock
  // fractions gives smooth, predictable motion no matter what the
  // recorded data looks like.
  //
  // The tradeoff: we're showing an idealized uniform-rate replay, not
  // a literal replay of the original throughput curve. The chart below
  // is still sourced from real timeline data so the actual throughput
  // story is visible there.

  // ---- Sync path --------------------------------------------------------
  const syncDuration = data.sync.finishedAt
    ? Math.max(1, data.sync.finishedAt - data.sync.startedAt)
    : 1;
  const syncFrac = easeProgress(Math.min(1, virtualMs / syncDuration));
  const syncCompleted = Math.min(
    data.sync.completed,
    Math.round(data.sync.completed * syncFrac),
  );
  const syncDoneByNow = virtualMs >= syncDuration;
  const syncStartedAt = anchorNow - virtualMs;

  // Scale throttles/points/pointsConsumed by progress so the header ticks
  // up during replay instead of showing the final number from frame 1.
  const scaledPoints =
    typeof data.sync.pointsConsumed === "number"
      ? data.sync.pointsConsumed * syncFrac
      : undefined;
  const scaledThrottles = Math.round(data.sync.throttles * syncFrac);
  const scaledErrors = Math.round(data.sync.errors * syncFrac);

  // ---- Bulk path (aggregate + per-op) -----------------------------------
  const bulkRealStart = data.bulk.startedAt;
  const bulkDuration = data.bulk.finishedAt
    ? Math.max(1, data.bulk.finishedAt - bulkRealStart)
    : 1;
  const bulkFrac = easeProgress(Math.min(1, virtualMs / bulkDuration));
  const bulkCompleted = Math.min(
    data.bulk.completed,
    Math.round(data.bulk.completed * bulkFrac),
  );
  const bulkDoneByNow = virtualMs >= bulkDuration;
  const bulkOffset = anchorNow - virtualMs - bulkRealStart;

  // Per sub-op: each runs between its own real `[startedAt, finishedAt]`
  // window inside the overall benchmark. Convert virtualMs to that window's
  // fraction and fade the op's count up accordingly.
  const operations = data.bulk.operations.map((op) => {
    const opStartRel = op.startedAt - bulkRealStart;
    const opEndRel = op.finishedAt ? op.finishedAt - bulkRealStart : undefined;

    const isQueuedInReplay = virtualMs < opStartRel;
    const isDoneInReplay = opEndRel !== undefined && virtualMs >= opEndRel;

    const replayStatus = isQueuedInReplay
      ? "QUEUED"
      : isDoneInReplay
        ? op.status === "COMPLETED" ||
          op.status === "FAILED" ||
          op.status === "CANCELED" ||
          op.status === "EXPIRED"
          ? op.status
          : "COMPLETED"
        : "RUNNING";

    let opCompletedNow: number;
    if (isQueuedInReplay) {
      opCompletedNow = 0;
    } else if (isDoneInReplay) {
      opCompletedNow = op.completed;
    } else if (opEndRel !== undefined && opEndRel > opStartRel) {
      const opFrac = easeProgress(
        (virtualMs - opStartRel) / (opEndRel - opStartRel),
      );
      opCompletedNow = Math.min(op.total, Math.round(op.completed * opFrac));
    } else {
      opCompletedNow = 0;
    }

    // Bulk sub-op timestamps need to be shifted so the UI computes the
    // right elapsed durations from `now - startedAt`. If the op hasn't
    // started yet in replay, we leave startedAt in the future (so the UI
    // won't show a stale "running for 2h" label for a queued chunk).
    const replayStartedAt = isQueuedInReplay
      ? anchorNow + (opStartRel - virtualMs)
      : op.startedAt + bulkOffset;
    const replayFinishedAt = isDoneInReplay && op.finishedAt
      ? op.finishedAt + bulkOffset
      : undefined;

    return {
      ...op,
      status: replayStatus,
      completed: opCompletedNow,
      startedAt: replayStartedAt,
      finishedAt: replayFinishedAt,
    };
  });

  // Aggregate `bulk.completed` shown in the header + single-op progress
  // bar. For multi-op runs we sum the per-op counts (each op already
  // eased against its own window), which gives a proper
  // staircase-of-fades as chunks enter and exit the active pool. For
  // single-op runs the per-op sum equals the top-level `bulkCompleted`
  // computed above — either source works, we just go with the per-op
  // one for consistency.
  const perOpAggregate = operations.reduce(
    (sum, op) => sum + (op.completed || 0),
    0,
  );
  const aggregatedBulkCompleted =
    operations.length > 1 ? perOpAggregate : bulkCompleted;

  return {
    ...data,
    startedAt: anchorNow - virtualMs,
    sync: {
      ...data.sync,
      completed: syncCompleted,
      done: syncDoneByNow,
      startedAt: syncStartedAt,
      finishedAt: syncDoneByNow
        ? syncStartedAt + (data.sync.finishedAt! - data.sync.startedAt)
        : undefined,
      throttles: scaledThrottles,
      errors: scaledErrors,
      pointsConsumed: scaledPoints,
    },
    bulk: {
      ...data.bulk,
      completed: aggregatedBulkCompleted,
      done: bulkDoneByNow,
      startedAt: bulkRealStart + bulkOffset,
      finishedAt: bulkDoneByNow && data.bulk.finishedAt
        ? data.bulk.finishedAt + bulkOffset
        : undefined,
      operations,
      status: bulkDoneByNow ? (data.bulk.status || "COMPLETED") : "RUNNING",
    },
    // Trim the timeline to points up to `virtualMs` so the chart grows
    // alongside the progress bars. We deliberately do NOT append a
    // synthetic trailing point here: the chart is sourced from real
    // recorded samples, while the progress bars are driven by our
    // eased elapsed-fraction math. Splicing the eased value onto the
    // end of the real data produces a tiny visible step at the tip of
    // each line every frame. Letting the chart just show the real
    // samples up to `virtualMs` is cleaner and matches the "chart tells
    // the truth about throughput" invariant.
    timeline: buildReplayTimeline(data.timeline, virtualMs),
  };
}

/** Max points we feed to the chart. Above this we downsample — recharts
 *  slows noticeably with more than a few thousand points. */
const MAX_CHART_POINTS = 500;

function buildReplayTimeline(
  timeline: BenchmarkResultsData["timeline"],
  virtualMs: number,
): BenchmarkResultsData["timeline"] {
  // Binary search for the first point past `virtualMs` and slice there.
  // `filter` would be O(n) every frame for what's often a 10k+ point
  // timeline — wasted work at 60fps.
  let lo = 0;
  let hi = timeline.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid]!.timestamp <= virtualMs) lo = mid + 1;
    else hi = mid;
  }
  let truncated = timeline.slice(0, lo);

  // Downsample: keep first, last, and every Nth in between. Preserves the
  // overall curve shape while keeping the chart snappy on huge runs.
  if (truncated.length > MAX_CHART_POINTS) {
    const stride = Math.ceil(truncated.length / MAX_CHART_POINTS);
    const downsampled: typeof truncated = [];
    for (let i = 0; i < truncated.length; i += stride) {
      downsampled.push(truncated[i]!);
    }
    // Ensure the final sample is always present so the chart's tail
    // matches the current playback position.
    const last = truncated[truncated.length - 1]!;
    if (downsampled[downsampled.length - 1] !== last) downsampled.push(last);
    truncated = downsampled;
  }
  return truncated;
}
