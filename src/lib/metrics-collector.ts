/**
 * Performance metrics collection and visualization
 */

import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ChartJSNodeCanvas } from "chartjs-node-canvas";

export interface DataPoint {
  timestamp: number; // ms since benchmark start
  resourcesCreated: number;
  method: "sync" | "bulk";
}

export interface BenchmarkResult {
  totalTimeMs: number;
  resourcesCreated: number;
  resourcesPerSecond: number;
  errors: number;
  throttles?: number; // Only for sync API
  inputSizeBytes?: number; // Size of input JSONL data
  dataPoints: DataPoint[];
}

export interface BenchmarkResults {
  sync?: BenchmarkResult;
  bulk?: BenchmarkResult;
}

/**
 * Collects time-series performance metrics during benchmark execution
 */
export class MetricsCollector {
  private syncDataPoints: DataPoint[] = [];
  private bulkDataPoints: DataPoint[] = [];
  private syncStartTime: number | null = null;
  private bulkStartTime: number | null = null;
  private syncErrors = 0;
  private syncThrottles = 0;
  private bulkErrors = 0;
  private syncLastRecorded = 0;
  private bulkInputSizeBytes = 0;
  private readonly targetDataPoints = 200; // Target number of data points to collect for sync

  constructor(
    private readonly outputDir: string,
    private readonly totalResourceCount: number = 1000
  ) {}

  /**
   * Calculate sampling interval based on total count
   * Returns how many resources should be created between data point recordings
   */
  private getSamplingInterval(): number {
    // For small counts, record every update
    if (this.totalResourceCount < 1000) {
      return 1;
    }

    // For larger counts, calculate interval to get ~targetDataPoints samples
    return Math.max(1, Math.floor(this.totalResourceCount / this.targetDataPoints));
  }

  /**
   * Mark the start of sync API benchmark
   */
  startSync(): void {
    this.syncStartTime = Date.now();
    this.syncDataPoints = [];
    this.syncErrors = 0;
    this.syncThrottles = 0;
    this.syncLastRecorded = 0;
  }

  /**
   * Mark the start of bulk operations benchmark
   */
  startBulk(inputSizeBytes?: number): void {
    this.bulkStartTime = Date.now();
    this.bulkDataPoints = [];
    this.bulkErrors = 0;
    this.bulkInputSizeBytes = inputSizeBytes ?? 0;
  }

  /**
   * Record a sync API data point (with adaptive sampling)
   */
  recordSync(resourcesCreated: number): void {
    if (this.syncStartTime === null) {
      throw new Error("Sync benchmark not started");
    }

    const interval = this.getSamplingInterval();
    const shouldRecord =
      resourcesCreated === 0 || // Always record first
      resourcesCreated >= this.totalResourceCount || // Always record last
      (resourcesCreated - this.syncLastRecorded) >= interval;

    if (shouldRecord) {
      this.syncDataPoints.push({
        timestamp: Date.now() - this.syncStartTime,
        resourcesCreated,
        method: "sync",
      });
      this.syncLastRecorded = resourcesCreated;
    }
  }

  /**
   * Record a bulk operations data point (no sampling - bulk is already slow)
   */
  recordBulk(resourcesCreated: number): void {
    if (this.bulkStartTime === null) {
      throw new Error("Bulk benchmark not started");
    }

    this.bulkDataPoints.push({
      timestamp: Date.now() - this.bulkStartTime,
      resourcesCreated,
      method: "bulk",
    });
  }

  /**
   * Record a sync API error
   */
  recordSyncError(): void {
    this.syncErrors++;
  }

  /**
   * Record a sync API throttle
   */
  recordSyncThrottle(): void {
    this.syncThrottles++;
  }

  /**
   * Record a bulk operations error
   */
  recordBulkError(): void {
    this.bulkErrors++;
  }

  /**
   * Get sync API results
   */
  getSyncResults(): BenchmarkResult | null {
    if (this.syncStartTime === null || this.syncDataPoints.length === 0) {
      return null;
    }

    const lastPoint = this.syncDataPoints[this.syncDataPoints.length - 1];
    if (!lastPoint) return null;

    const totalTimeMs = lastPoint.timestamp;
    const resourcesCreated = lastPoint.resourcesCreated;
    const resourcesPerSecond = (resourcesCreated / totalTimeMs) * 1000;

    return {
      totalTimeMs,
      resourcesCreated,
      resourcesPerSecond,
      errors: this.syncErrors,
      throttles: this.syncThrottles,
      dataPoints: this.syncDataPoints,
    };
  }

  /**
   * Get bulk operations results
   */
  getBulkResults(): BenchmarkResult | null {
    if (this.bulkStartTime === null || this.bulkDataPoints.length === 0) {
      return null;
    }

    const lastPoint = this.bulkDataPoints[this.bulkDataPoints.length - 1];
    if (!lastPoint) return null;

    const totalTimeMs = lastPoint.timestamp;
    const resourcesCreated = lastPoint.resourcesCreated;
    const resourcesPerSecond = (resourcesCreated / totalTimeMs) * 1000;

    return {
      totalTimeMs,
      resourcesCreated,
      resourcesPerSecond,
      errors: this.bulkErrors,
      inputSizeBytes: this.bulkInputSizeBytes,
      dataPoints: this.bulkDataPoints,
    };
  }

  /**
   * Save results to JSON and generate visualization
   */
  async save(): Promise<BenchmarkResults> {
    const syncResults = this.getSyncResults();
    const bulkResults = this.getBulkResults();

    const results: BenchmarkResults = {};
    if (syncResults) results.sync = syncResults;
    if (bulkResults) results.bulk = bulkResults;

    // Ensure output directory exists
    await mkdir(this.outputDir, { recursive: true });

    // Save raw metrics as JSON
    const metricsPath = join(this.outputDir, "metrics.json");
    await writeFile(metricsPath, JSON.stringify(results, null, 2));

    // Generate visualization chart
    await this.generateVisualization(results);

    return results;
  }

  /**
   * Generate chart visualization using Chart.js
   */
  private async generateVisualization(results: BenchmarkResults): Promise<void> {
    const width = 1200;
    const height = 600;
    const chartJSNodeCanvas = new ChartJSNodeCanvas({
      width,
      height,
      backgroundColour: 'white'
    });

    // Determine appropriate time unit based on max time
    const maxTimeMs = Math.max(
      results.sync?.totalTimeMs ?? 0,
      results.bulk?.totalTimeMs ?? 0
    );

    const seconds = maxTimeMs / 1000;
    const minutes = seconds / 60;
    const hours = minutes / 60;

    let timeDivisor: number;
    let timeLabel: string;

    if (hours >= 1) {
      timeDivisor = 1000 * 60 * 60; // Convert to hours
      timeLabel = "Time (hours)";
    } else if (minutes >= 1) {
      timeDivisor = 1000 * 60; // Convert to minutes
      timeLabel = "Time (minutes)";
    } else {
      timeDivisor = 1000; // Convert to seconds
      timeLabel = "Time (seconds)";
    }

    // Prepare datasets
    const datasets: Array<{
      label: string;
      data: Array<{ x: number; y: number }>;
      borderColor: string;
      backgroundColor: string;
      borderWidth: number;
    }> = [];

    if (results.sync) {
      datasets.push({
        label: "Synchronous API",
        data: results.sync.dataPoints.map((p) => ({
          x: p.timestamp / timeDivisor,
          y: p.resourcesCreated,
        })),
        borderColor: "rgb(54, 162, 235)",
        backgroundColor: "rgba(54, 162, 235, 0.1)",
        borderWidth: 2,
      });
    }

    if (results.bulk) {
      datasets.push({
        label: "Bulk Operations API",
        data: results.bulk.dataPoints.map((p) => ({
          x: p.timestamp / timeDivisor,
          y: p.resourcesCreated,
        })),
        borderColor: "rgb(255, 99, 132)",
        backgroundColor: "rgba(255, 99, 132, 0.1)",
        borderWidth: 2,
      });
    }

    // Build summary text
    const summaryLines: string[] = [];
    if (results.sync) {
      summaryLines.push(
        `Sync: ${results.sync.resourcesPerSecond.toFixed(2)} resources/sec`
      );
    }
    if (results.bulk) {
      summaryLines.push(
        `Bulk: ${results.bulk.resourcesPerSecond.toFixed(2)} resources/sec`
      );
    }

    // Chart configuration
    const configuration = {
      type: "line" as const,
      data: {
        datasets,
      },
      options: {
        responsive: false,
        plugins: {
          title: {
            display: true,
            text: "Shopify API Performance Comparison",
            font: {
              size: 18,
              weight: "bold" as const,
            },
          },
          legend: {
            display: true,
            position: "top" as const,
          },
          subtitle: {
            display: summaryLines.length > 0,
            text: summaryLines.join(" | "),
            font: {
              size: 12,
            },
          },
        },
        scales: {
          x: {
            type: "linear" as const,
            title: {
              display: true,
              text: timeLabel,
            },
          },
          y: {
            type: "linear" as const,
            title: {
              display: true,
              text: "Resources Created",
            },
            beginAtZero: true,
          },
        },
      },
    };

    // Generate chart as PNG buffer
    const buffer = await chartJSNodeCanvas.renderToBuffer(configuration);

    // Save to file
    const chartPath = join(this.outputDir, "comparison.png");
    await writeFile(chartPath, buffer);
  }
}
