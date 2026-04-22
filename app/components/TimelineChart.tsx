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
}

function formatTimeLabel(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function getTimeAxisLabel(maxSeconds: number): string {
  if (maxSeconds < 60) return "Seconds";
  if (maxSeconds < 3600) return "Time (minutes)";
  return "Time (hours)";
}

export function TimelineChart({ data, totalProducts }: TimelineChartProps) {
  // Determine how many bulk sub-ops exist
  const maxOps = data.reduce((max, p) => Math.max(max, p.bulkOps?.length || 0), 0);

  // Convert timestamps to seconds for x-axis
  const chartData = data.map((point) => {
    const entry: Record<string, number> = {
      seconds: Math.round(point.timestamp / 1000),
      "Sync API": point.syncCompleted,
      "Bulk API": point.bulkCompleted,
    };
    if (point.bulkOps && maxOps > 1) {
      point.bulkOps.forEach((count, i) => {
        entry[`Bulk #${i + 1}`] = count;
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

  return (
    <ResponsiveContainer width="100%" height={300}>
      <LineChart data={finalData} margin={{ top: 5, right: 20, left: 0, bottom: 5 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--p-color-border, #e1e3e5)" />
        <XAxis
          dataKey="seconds"
          label={{ value: getTimeAxisLabel(maxSeconds), position: "insideBottom", offset: -2 }}
          tickFormatter={formatTimeLabel}
          tick={{ fontSize: 12 }}
        />
        <YAxis
          domain={[0, totalProducts]}
          label={{ value: "Products Created", angle: -90, position: "insideLeft", offset: 10 }}
          tick={{ fontSize: 12 }}
        />
        <Tooltip
          labelFormatter={(value) => `Time: ${formatTimeLabel(value as number)}`}
          contentStyle={{
            backgroundColor: "var(--p-color-bg-surface, #fff)",
            border: "1px solid var(--p-color-border, #e1e3e5)",
            borderRadius: "8px",
            fontSize: 13,
          }}
        />
        <Legend />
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
        {maxOps > 1 && Array.from({ length: maxOps }, (_, i) => (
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
