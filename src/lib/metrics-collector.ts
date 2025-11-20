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
  operationId?: string; // For bulk operations - which operation this point belongs to
}

export interface BenchmarkResult {
  totalTimeMs: number;
  resourcesCreated: number;
  resourcesPerSecond: number;
  errors: number;
  throttles?: number; // Only for sync API
  inputSizeBytes?: number; // Size of input JSONL data
  dataPoints: DataPoint[];
  operationIds?: string[]; // Bulk operation IDs (only for bulk API)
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
  private bulkOperationIds: string[] = [];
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
  recordBulk(resourcesCreated: number, operationId?: string): void {
    if (this.bulkStartTime === null) {
      throw new Error("Bulk benchmark not started");
    }

    const dataPoint: DataPoint = {
      timestamp: Date.now() - this.bulkStartTime,
      resourcesCreated,
      method: "bulk",
    };

    if (operationId) {
      dataPoint.operationId = operationId;
    }

    this.bulkDataPoints.push(dataPoint);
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
   * Set bulk operation IDs for reporting
   */
  setBulkOperationIds(operationIds: string[]): void {
    this.bulkOperationIds = operationIds;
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

    const result: BenchmarkResult = {
      totalTimeMs,
      resourcesCreated,
      resourcesPerSecond,
      errors: this.bulkErrors,
      inputSizeBytes: this.bulkInputSizeBytes,
      dataPoints: this.bulkDataPoints,
    };

    if (this.bulkOperationIds.length > 0) {
      result.operationIds = this.bulkOperationIds;
    }

    return result;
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

    // Generate visualization chart (static image)
    await this.generateVisualization(results);

    // Generate interactive HTML chart
    await this.generateInteractiveChart(results);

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

  /**
   * Generate interactive HTML chart with hover tooltips
   */
  private async generateInteractiveChart(results: BenchmarkResults): Promise<void> {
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
      timeDivisor = 1000 * 60 * 60;
      timeLabel = "Time (hours)";
    } else if (minutes >= 1) {
      timeDivisor = 1000 * 60;
      timeLabel = "Time (minutes)";
    } else {
      timeDivisor = 1000;
      timeLabel = "Time (seconds)";
    }

    // Prepare datasets for Chart.js
    const datasets: any[] = [];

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
      // Add data points with operation IDs for tooltips
      const bulkData = results.bulk.dataPoints.map((p) => ({
        x: p.timestamp / timeDivisor,
        y: p.resourcesCreated,
        operationId: p.operationId || "unknown",
      }));

      datasets.push({
        label: "Bulk Operations API",
        data: bulkData,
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

    const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Shopify API Benchmark - Interactive Chart</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      margin: 0;
      padding: 20px;
      background: #f5f5f5;
    }
    .container {
      max-width: 1400px;
      margin: 0 auto;
      background: white;
      padding: 30px;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    h1 {
      color: #333;
      margin-top: 0;
    }
    .subtitle {
      color: #666;
      font-size: 14px;
      margin-bottom: 20px;
    }
    #chartContainer {
      position: relative;
      height: 600px;
      margin-top: 20px;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>Shopify API Performance Benchmark</h1>
    <div class="subtitle">${summaryLines.join(" | ")}</div>
    <div id="chartContainer">
      <canvas id="benchmarkChart"></canvas>
    </div>
  </div>

  <script>
    const ctx = document.getElementById('benchmarkChart').getContext('2d');
    const chart = new Chart(ctx, {
      type: 'line',
      data: {
        datasets: ${JSON.stringify(datasets)}
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: 'nearest',
          axis: 'x',
          intersect: false
        },
        plugins: {
          title: {
            display: true,
            text: 'Shopify API Performance Comparison',
            font: {
              size: 16
            }
          },
          tooltip: {
            callbacks: {
              label: function(context) {
                let label = context.dataset.label || '';
                if (label) {
                  label += ': ';
                }
                label += context.parsed.y + ' resources';

                // Add operation ID for bulk operations
                if (context.raw && context.raw.operationId) {
                  const shortId = context.raw.operationId.split('/').pop() || context.raw.operationId;
                  label += ' (Op ' + shortId + ')';
                }

                return label;
              },
              title: function(context) {
                return '${timeLabel}: ' + context[0].parsed.x.toFixed(2);
              }
            }
          },
          legend: {
            display: true,
            position: 'top'
          }
        },
        scales: {
          x: {
            type: 'linear',
            title: {
              display: true,
              text: '${timeLabel}'
            }
          },
          y: {
            type: 'linear',
            title: {
              display: true,
              text: 'Resources Created'
            },
            beginAtZero: true
          }
        }
      }
    });
  </script>
</body>
</html>`;

    const htmlPath = join(this.outputDir, "comparison.html");
    await writeFile(htmlPath, htmlContent);
  }
}
