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
function computeTimeTicks(maxSeconds: number): number[] {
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
  // Always include the final point so the chart doesn't look truncated.
  if (ticks[ticks.length - 1] !== maxSeconds) ticks.push(maxSeconds);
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

export function TimelineChart({ data, totalProducts, yAxisLabel = "Products Created" }: TimelineChartProps) {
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

  const xTicks = computeTimeTicks(maxSeconds);
  // Clamp the y-axis upper bound to either the configured total (for
  // mutation runs where we know it up front) or the nice-ceil of the
  // highest observed value (for query runs where `totalProducts` comes
  // from a potentially-imprecise preflight count). Either way the axis
  // ends on a round number instead of something like 382343.
  const observedMax = Math.max(
    ...finalData.flatMap((d) =>
      Object.entries(d)
        .filter(([k]) => k !== "seconds")
        .map(([, v]) => (typeof v === "number" ? v : 0)),
    ),
  );
  const yMax = niceCeil(Math.max(totalProducts, observedMax));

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
          domain={[0, maxSeconds]}
          ticks={xTicks}
          label={{ value: getTimeAxisLabel(maxSeconds), position: "insideBottom", offset: -8 }}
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
