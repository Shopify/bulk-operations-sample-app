export const SYNC_COLOR = "#2196F3";
export const BULK_COLOR = "#4CAF50";

/** One color per concurrent bulk operation (up to 5). */
export const BULK_OP_COLORS = [
  "#FF7043", // deep orange
  "#AB47BC", // purple
  "#26A69A", // teal
  "#FFA726", // orange
  "#42A5F5", // light blue
];

export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (minutes < 60) return `${minutes}m ${secs.toFixed(0)}s`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) return `${hours}h ${mins}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}
