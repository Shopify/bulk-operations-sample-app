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
 * We walk the timeline at `realDuration / targetSeconds` speed, and at
 * each animation frame we synthesize a fake "live" BenchmarkData — with
 * `startedAt`, `finishedAt`, `completed` counts, and per-op state — then
 * hand it to the same `BenchmarkProgress` component that renders the
 * real live view. That way the replay gets all the same per-op cards,
 * chart, and point-budget telemetry for free.
 *
 * Key trick: we interpolate *between* timeline points so motion stays
 * smooth even when the original timeline sampled every ~1s. Per-op
 * status (QUEUED / RUNNING / COMPLETED / FAILED) is derived from each
 * op's `startedAt` + `finishedAt` timestamps relative to the synthetic
 * current time, so the Active / Done sections reshuffle over the replay.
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
            (<s-text type="strong">{speed.toFixed(1)}x</s-text> speed). Everything
            below \u2014 per-op progress, the chart, points/sec \u2014 updates as if
            the benchmark were running right now.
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

      <BenchmarkProgress data={synthesized as any} />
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
 * Find the timeline points bracketing `virtualMs` and interpolate linearly
 * between them for `syncCompleted` / `bulkCompleted` / per-op counts. Gives
 * us smooth motion between the recorded samples.
 */
function interpolateTimeline(
  timeline: BenchmarkResultsData["timeline"],
  virtualMs: number,
): {
  syncCompleted: number;
  bulkCompleted: number;
  bulkOps: number[];
} {
  if (timeline.length === 0) {
    return { syncCompleted: 0, bulkCompleted: 0, bulkOps: [] };
  }
  // Before the first sample: counts are 0.
  if (virtualMs <= timeline[0]!.timestamp) {
    return {
      syncCompleted: 0,
      bulkCompleted: 0,
      bulkOps: (timeline[0]!.bulkOps ?? []).map(() => 0),
    };
  }
  // After the last sample: pin to the final values.
  const last = timeline[timeline.length - 1]!;
  if (virtualMs >= last.timestamp) {
    return {
      syncCompleted: last.syncCompleted,
      bulkCompleted: last.bulkCompleted,
      bulkOps: last.bulkOps ?? [],
    };
  }

  // Binary search for the right bracketing pair. 500k-product runs have
  // timelines with tens of thousands of points; linear search at 60fps
  // would show up as a CPU blip on the replay.
  let lo = 0;
  let hi = timeline.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid]!.timestamp <= virtualMs) lo = mid;
    else hi = mid;
  }
  const a = timeline[lo]!;
  const b = timeline[hi]!;
  const span = Math.max(1, b.timestamp - a.timestamp);
  const frac = (virtualMs - a.timestamp) / span;
  const lerp = (x: number, y: number) => x + (y - x) * frac;

  const aOps = a.bulkOps ?? [];
  const bOps = b.bulkOps ?? [];
  const maxOps = Math.max(aOps.length, bOps.length);
  const bulkOps: number[] = [];
  for (let i = 0; i < maxOps; i++) {
    bulkOps.push(lerp(aOps[i] ?? 0, bOps[i] ?? 0));
  }

  return {
    syncCompleted: lerp(a.syncCompleted, b.syncCompleted),
    bulkCompleted: lerp(a.bulkCompleted, b.bulkCompleted),
    bulkOps,
  };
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
  const interp = interpolateTimeline(data.timeline, virtualMs);

  // Derive sync fields: clock starts at (anchorNow - virtualMs) so elapsed
  // reads as `virtualMs` when the UI does (now - startedAt).
  const syncStartedAt = anchorNow - virtualMs;
  const syncDoneByNow = Boolean(
    data.sync.finishedAt &&
      virtualMs >= data.sync.finishedAt - data.sync.startedAt,
  );

  // Scale throttles/points/pointsConsumed by progress so the header ticks
  // up during replay instead of showing the final number from frame 1.
  const syncProgressFrac = data.sync.total > 0
    ? Math.min(1, interp.syncCompleted / data.sync.total)
    : 0;
  const scaledPoints =
    typeof data.sync.pointsConsumed === "number"
      ? data.sync.pointsConsumed * syncProgressFrac
      : undefined;
  const scaledThrottles = Math.round(data.sync.throttles * syncProgressFrac);
  const scaledErrors = Math.round(data.sync.errors * syncProgressFrac);

  // Bulk timestamps likewise — but also rebuild each sub-op so its status
  // depends on whether `virtualMs` is before / during / after it ran.
  const bulkRealStart = data.bulk.startedAt;
  const bulkOffset = anchorNow - virtualMs - bulkRealStart;
  const operations = data.bulk.operations.map((op, i) => {
    const opStartRel = op.startedAt - bulkRealStart;
    const opEndRel = op.finishedAt
      ? op.finishedAt - bulkRealStart
      : undefined;

    const isQueuedInReplay = virtualMs < opStartRel;
    const isDoneInReplay =
      opEndRel !== undefined && virtualMs >= opEndRel;
    const isActiveInReplay = !isQueuedInReplay && !isDoneInReplay;

    const replayStatus = isQueuedInReplay
      ? "QUEUED"
      : isDoneInReplay
        ? // Keep terminal statuses truthful (COMPLETED / FAILED / CANCELED).
          op.status === "COMPLETED" ||
          op.status === "FAILED" ||
          op.status === "CANCELED" ||
          op.status === "EXPIRED"
          ? op.status
          : "COMPLETED"
        : "RUNNING";

    // Interpolated per-op completed count, clamped to its total.
    const interpCompleted = Math.min(
      op.total,
      Math.round(interp.bulkOps[i] ?? 0),
    );

    // Bulk sub-op timestamps need to be shifted so the UI computes the
    // right elapsed durations from `now - startedAt`. If the op hasn't
    // started yet in replay, we leave startedAt in the future (so the UI\n    // won't show a stale \"running for 2h\" label for a queued chunk).
    const replayStartedAt = isQueuedInReplay
      ? anchorNow + (opStartRel - virtualMs)
      : op.startedAt + bulkOffset;
    const replayFinishedAt = isDoneInReplay && op.finishedAt
      ? op.finishedAt + bulkOffset
      : undefined;

    return {
      ...op,
      status: replayStatus,
      completed: isActiveInReplay ? interpCompleted : (isDoneInReplay ? op.completed : 0),
      startedAt: replayStartedAt,
      finishedAt: replayFinishedAt,
    };
  });

  // Only advance the overall done flag once we've passed the end.
  const bulkDoneByNow = Boolean(
    data.bulk.finishedAt &&
      virtualMs >= data.bulk.finishedAt - bulkRealStart,
  );

  return {
    ...data,
    startedAt: anchorNow - virtualMs,
    sync: {
      ...data.sync,
      completed: Math.round(interp.syncCompleted),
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
      completed: Math.round(interp.bulkCompleted),
      done: bulkDoneByNow,
      startedAt: bulkRealStart + bulkOffset,
      finishedAt: bulkDoneByNow && data.bulk.finishedAt
        ? data.bulk.finishedAt + bulkOffset
        : undefined,
      operations,
      status: bulkDoneByNow ? (data.bulk.status || "COMPLETED") : "RUNNING",
    },
    // Trim the timeline to points up to `virtualMs` so the chart grows
    // alongside the progress bars instead of drawing the whole curve
    // from frame 1. Also adds a synthetic trailing point at the current
    // virtual timestamp so the line keeps up with interpolated counts.
    timeline: buildReplayTimeline(data.timeline, virtualMs, interp),
  };
}

/** Max points we feed to the chart. Above this we downsample — recharts
 *  slows noticeably with more than a few thousand points. */
const MAX_CHART_POINTS = 500;

function buildReplayTimeline(
  timeline: BenchmarkResultsData["timeline"],
  virtualMs: number,
  interp: { syncCompleted: number; bulkCompleted: number; bulkOps: number[] },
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
  if (truncated.length === 0 || truncated[truncated.length - 1]!.timestamp < virtualMs) {
    truncated.push({
      timestamp: virtualMs,
      syncCompleted: Math.round(interp.syncCompleted),
      bulkCompleted: Math.round(interp.bulkCompleted),
      bulkOps: interp.bulkOps.map((v) => Math.round(v)),
    });
  }
  // Downsample: keep first, last, and every Nth in between. Preserves the
  // overall curve shape while keeping the chart snappy on huge runs.
  if (truncated.length > MAX_CHART_POINTS) {
    const stride = Math.ceil(truncated.length / MAX_CHART_POINTS);
    const downsampled: typeof truncated = [];
    for (let i = 0; i < truncated.length; i += stride) {
      downsampled.push(truncated[i]!);
    }
    // Ensure the final point is always present so the chart's tail lines
    // up with the progress bars.
    const last = truncated[truncated.length - 1]!;
    if (downsampled[downsampled.length - 1] !== last) downsampled.push(last);
    truncated = downsampled;
  }
  return truncated;
}
