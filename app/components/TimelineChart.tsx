import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from "recharts";
import { SYNC_COLOR, BULK_COLOR, BULK_OP_COLORS } from "../lib/colors";

interface TimelinePoint {
  timestamp: number;
  syncCompleted: number;
  bulkCompleted: number;
  bulkOps?: number[];
}

interface TimelineChartProps {
  data: TimelinePoint[];
  totalProducts: number;
  /**
   * Vertical axis label. Defaults to "Products Created" for back-compat; a
   * mutation benchmark should pass "Products Imported", a query benchmark
   * "Products Exported".
   */
  yAxisLabel?: string;
  /**
   * Live-running benchmark. When true the x-axis extends past the current
   * data tip — either to the projected ETA based on current throughput, or
   * to a fixed headroom if we don't have enough data to project yet. This
   * keeps the lines moving across the chart instead of pinned to the
   * right edge where progress isn't visible.
   */
  live?: boolean;
}

/**
 * Human-friendly tick label. `forAxis=true` produces a compact form safe
 * for rendering below the x-axis; the tooltip uses the long form via
 * `forAxis=false`.
 */
function formatTimeLabel(seconds: number, forAxis = false): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (forAxis) return s === 0 ? `${m}m` : `${m}m${s}s`;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (forAxis) return m === 0 ? `${h}h` : `${h}h${m}m`;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function getTimeAxisLabel(maxSeconds: number): string {
  if (maxSeconds < 60) return "Seconds";
  if (maxSeconds < 3600) return "Time (minutes)";
  return "Time (hours)";
}

/**
 * Generate ~6-8 round tick values across the time domain. Without this,
 * recharts either plots a tick per data point (unreadable at minute scale)
 * or picks awkward intervals like 26s, 43s.
 */
function computeTimeTicks(maxSeconds: number, options?: { pinLast?: boolean }): number[] {
  if (maxSeconds <= 0) return [0];

  // Candidate step sizes that produce round, readable labels.
  const targetSteps = 6;
  const candidates = [
    1, 2, 5, 10, 15, 30, 60,
    120, 300, 600, 900, 1800,
    3600, 7200, 10800, 21600, 43200,
  ];
  const ideal = maxSeconds / targetSteps;
  const step = candidates.find((c) => c >= ideal) ?? candidates[candidates.length - 1]!;

  const ticks: number[] = [];
  for (let t = 0; t <= maxSeconds; t += step) ticks.push(t);
  // Pin the final tick to the actual max when requested. Useful on
  // completed runs to show the precise end time (e.g. "3m11s"). Avoided on
  // live runs because the projected domain keeps shifting and the
  // ragged tick label would flicker every poll.
  if (options?.pinLast && ticks[ticks.length - 1] !== maxSeconds) {
    ticks.push(maxSeconds);
  }
  return ticks;
}

/** Round a count up to a nice round number so the y-axis domain looks tidy. */
function niceCeil(value: number): number {
  if (value <= 0) return 10;
  const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
  const normalized = value / magnitude;
  let nice: number;
  if (normalized <= 1) nice = 1;
  else if (normalized <= 2) nice = 2;
  else if (normalized <= 2.5) nice = 2.5;
  else if (normalized <= 5) nice = 5;
  else nice = 10;
  return nice * magnitude;
}

/**
 * Round-number horizons the x-axis can land on. The axis snaps *up* to the
 * next bucket whenever the ideal horizon exceeds the current one, which
 * keeps the domain stable across polls: tip position shifts by real elapsed
 * time (visible motion) instead of both tip and axis growing in lockstep
 * (no motion). Chosen so the tick intervals computed in `computeTimeTicks`
 * still land on clean minute/hour boundaries.
 */
const HORIZON_BUCKETS_SEC = [
  30, 60, 90, 120, 180, 240, 300, 360, 420, 540, 600,
  720, 900, 1080, 1200, 1500, 1800, 2100, 2400, 2700, 3000, 3300, 3600,
  4200, 4800, 5400, 6000, 6600, 7200,
  9000, 10800, 12600, 14400, 18000, 21600,
  25200, 28800, 36000, 43200, 57600, 72000, 86400,
];

function snapHorizonUp(seconds: number): number {
  if (seconds <= 0) return HORIZON_BUCKETS_SEC[0]!;
  const found = HORIZON_BUCKETS_SEC.find((c) => c >= seconds);
  if (found) return found;
  // Past 24h — just round up to the next whole hour.
  return Math.ceil(seconds / 3600) * 3600;
}

/**
 * Pick an x-axis upper bound. Static for completed runs (current tip);
 * projected + bucketed for live runs so the tips can visibly march across
 * the chart between rescales.
 *
 * The key insight: to make motion *visible*, the horizon has to stay
 * stable for a while so the tip's position changes as elapsed grows.
 * A continuously-sliding horizon (e.g. always 2× elapsed) keeps the tip
 * pinned at 50% forever, which is exactly what the first implementation
 * did wrong.
 *
 * Strategy: target the *projected ETA* (elapsed / progress-fraction),
 * snap up to a round bucket, but clamp it within [1.5× elapsed, 4× elapsed].
 * As elapsed grows, the tip position grows proportionally within the
 * bucket; we only move to the next bucket when elapsed catches up past
 * the lower clamp. On a ≈50m-ETA run with elapsed=20m, we'd snap to a
 * 60m bucket (tip at 33%), and that stays until elapsed reaches ~40m
 * (tip at 67%), at which point we snap to 90m and the tip resets to
 * 44%. Net: tips visibly move *within* each bucket.
 */
function projectedDomainMax(
  maxSeconds: number,
  finalData: Array<Record<string, number>>,
  totalProducts: number,
): number {
  if (maxSeconds <= 0 || finalData.length === 0) return HORIZON_BUCKETS_SEC[0]!;
  const latest = finalData[finalData.length - 1]!;
  const syncNow = (latest["Sync API"] as number) || 0;
  const bulkNow = (latest["Bulk API"] as number) || 0;
  const bestProgress = Math.max(syncNow, bulkNow);

  // Haven't made real progress yet. Use a small fixed headroom so the tip
  // isn't glued to the right edge in the first few seconds of a run.
  if (bestProgress <= 0 || totalProducts <= 0) {
    return snapHorizonUp(Math.max(maxSeconds * 1.4, maxSeconds + 30));
  }

  // Extrapolate: at the current best rate, how long to hit totalProducts?
  const fraction = bestProgress / totalProducts;
  if (fraction >= 1) return snapHorizonUp(maxSeconds); // already done
  const projected = maxSeconds / fraction;

  // The tricky part: we're re-rendering on every poll, and the projected
  // ETA is roughly stable for a steady run. We want the bucket to stay
  // put between polls so elapsed advances visibly within it, and only
  // bump up when necessary.
  //
  // Lower bound: 1.25× elapsed — keeps the tip under 80% so there's always
  // a little runway past the data. As elapsed grows into a bucket this is
  // what forces a bump.
  // Upper bound: only tightens when projected is wildly unstable (early
  // on, or right at the end). 5× elapsed is loose enough that a stable
  // ETA stays inside it — avoiding the per-poll bucket creep that a
  // tight cap (e.g. 3×) causes when projection > cap.
  //
  // The lower bound is what gives us "tip advances visibly": elapsed
  // grows by (poll_interval) each render; lower bound grows by
  // 1.25×(poll_interval). As long as projected ≥ 1.25× elapsed (i.e.
  // we're under 80% done), the bucket holds and the tip marches.
  const minHorizon = maxSeconds * 1.25;
  const maxHorizon = maxSeconds * 5;
  const desired = Math.max(minHorizon, Math.min(projected, maxHorizon));
  return snapHorizonUp(desired);
}

export function TimelineChart({
  data,
  totalProducts,
  yAxisLabel = "Products Created",
  live = false,
}: TimelineChartProps) {
  // Determine how many bulk sub-ops exist
  const maxOps = data.reduce((max, p) => Math.max(max, p.bulkOps?.length || 0), 0);

  // Identify which ops have *actually progressed* so we can plot only
  // those. With 20+ queued ops, plotting a flat-at-zero line (plus legend
  // entry) for each one is visual noise that buries the interesting ones.
  // An op counts as interesting as soon as its latest value is > 0.
  const interestingOps = new Set<number>();
  for (const point of data) {
    if (!point.bulkOps) continue;
    point.bulkOps.forEach((count, i) => {
      if (count > 0) interestingOps.add(i);
    });
  }

  // Convert timestamps to seconds for x-axis
  const chartData = data.map((point) => {
    const entry: Record<string, number> = {
      seconds: Math.round(point.timestamp / 1000),
      "Sync API": point.syncCompleted,
      "Bulk API": point.bulkCompleted,
    };
    if (point.bulkOps && maxOps > 1) {
      point.bulkOps.forEach((count, i) => {
        if (interestingOps.has(i)) {
          entry[`Bulk #${i + 1}`] = count;
        }
      });
    }
    return entry;
  });

  // Deduplicate: keep last entry per second
  const deduped = new Map<number, (typeof chartData)[0]>();
  for (const point of chartData) {
    deduped.set(point.seconds, point);
  }
  const finalData = Array.from(deduped.values());
  const maxSeconds = finalData.length > 0 ? Math.max(...finalData.map((d) => d.seconds)) : 0;

  if (finalData.length === 0) {
    return (
      <div
        style={{
          height: 300,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          border: "1px dashed var(--p-color-border, #ccc)",
          borderRadius: "8px",
        }}
      >
        <s-text color="subdued">Waiting for data...</s-text>
      </div>
    );
  }

  // For live runs, project the domain past the current tip so the lines
  // visibly march across the chart. For completed runs we pin to the
  // actual last timestamp.
  const domainMax = live
    ? projectedDomainMax(maxSeconds, finalData, totalProducts)
    : maxSeconds;
  const xTicks = computeTimeTicks(domainMax, { pinLast: !live });
  const observedMax = Math.max(
    ...finalData.flatMap((d) =>
      Object.entries(d)
        .filter(([k]) => k !== "seconds")
        .map(([, v]) => (typeof v === "number" ? v : 0)),
    ),
  );
  // y-axis bound. For completed runs we pin to the configured total (or the
  // nice-ceil of the highest observed value when `totalProducts` came from a
  // potentially-imprecise preflight count) so the axis ends on a round
  // number rather than something like 382343.
  //
  // For live runs we auto-fit with hysteresis: grow the axis only when the
  // data has filled most of the current band, then jump to the next nice
  // tier. Without this, a 100K-product run pins the axis to 100K from t=0
  // and a slow sync path stays glued to the bottom (0.25% of the chart)
  // while bulk shoots up — sync looks like it's not running at all. With a
  // 0.7 threshold the axis sits at a sensible height (e.g. 1000) for the
  // first sync samples, then bumps to 2500/5000/10000/… as the data catches
  // up, always capped at the run's total target.
  const GROWTH_THRESHOLD = 0.7;
  const totalCeiling = totalProducts > 0 ? niceCeil(totalProducts) : Infinity;
  const yMax = live
    ? Math.min(niceCeil(observedMax / GROWTH_THRESHOLD), totalCeiling)
    : niceCeil(Math.max(totalProducts, observedMax));

  return (
    <ResponsiveContainer width="100%" height={340}>
      {/*
        Extra left + bottom margin keeps the axis labels from overlapping
        the tick numbers on wide charts. The legend lives outside the
        plot area with `verticalAlign: bottom` and `wrapperStyle` padding.
      */}
      <LineChart data={finalData} margin={{ top: 10, right: 24, left: 24, bottom: 16 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--p-color-border, #e1e3e5)" />
        <XAxis
          dataKey="seconds"
          type="number"
          domain={[0, domainMax]}
          ticks={xTicks}
          label={{ value: getTimeAxisLabel(domainMax), position: "insideBottom", offset: -8 }}
          tickFormatter={(v) => formatTimeLabel(v as number, true)}
          tick={{ fontSize: 12 }}
          tickMargin={8}
        />
        <YAxis
          domain={[0, yMax]}
          label={{
            value: yAxisLabel,
            angle: -90,
            position: "insideLeft",
            offset: -16,
            style: { textAnchor: "middle" },
          }}
          tick={{ fontSize: 12 }}
          tickFormatter={(v) => (v as number).toLocaleString()}
          width={80}
        />
        <Tooltip
          labelFormatter={(value) => `Time: ${formatTimeLabel(value as number)}`}
          formatter={(value: any, name: any) => [
            typeof value === "number" ? value.toLocaleString() : value,
            name,
          ]}
          contentStyle={{
            backgroundColor: "var(--p-color-bg-surface, #fff)",
            border: "1px solid var(--p-color-border, #e1e3e5)",
            borderRadius: "8px",
            fontSize: 13,
          }}
        />
        <Legend
          verticalAlign="bottom"
          align="center"
          iconType="plainline"
          wrapperStyle={{ paddingTop: 16, fontSize: 12 }}
        />
        <Line
          type="monotone"
          dataKey="Sync API"
          stroke={SYNC_COLOR}
          strokeWidth={2}
          dot={false}
          isAnimationActive={false}
        />
        <Line
          type="monotone"
          dataKey="Bulk API"
          stroke={BULK_COLOR}
          strokeWidth={2}
          dot={false}
          isAnimationActive={false}
        />
        {maxOps > 1 &&
          Array.from({ length: maxOps }, (_, i) => i)
            .filter((i) => interestingOps.has(i))
            .map((i) => (
              <Line
                key={`bulk-op-${i}`}
                type="monotone"
                dataKey={`Bulk #${i + 1}`}
                stroke={BULK_OP_COLORS[i % BULK_OP_COLORS.length]}
                strokeWidth={1}
                strokeDasharray="4 3"
                dot={false}
                isAnimationActive={false}
              />
            ))}
      </LineChart>
    </ResponsiveContainer>
  );
}
