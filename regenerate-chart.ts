/**
 * Regenerate comparison chart from existing metrics.json
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ChartJSNodeCanvas } from "chartjs-node-canvas";

interface DataPoint {
  timestamp: number;
  resourcesCreated: number;
  method: "sync" | "bulk";
}

interface MethodResults {
  totalTimeMs: number;
  resourcesCreated: number;
  resourcesPerSecond: number;
  errors: number;
  dataPoints: DataPoint[];
}

interface BenchmarkResults {
  bulk: MethodResults;
  sync: MethodResults;
  metadata?: {
    startTime: string;
    resourceType: string;
    inputSizeBytes: number;
  };
}

async function regenerateChart() {
  const metricsPath = join(process.cwd(), "benchmark-results", "metrics.json");
  const chartPath = join(process.cwd(), "benchmark-results", "comparison.png");

  // Read existing metrics
  const metricsData = await readFile(metricsPath, "utf-8");
  const results: BenchmarkResults = JSON.parse(metricsData);

  // Setup Chart.js canvas
  const width = 1200;
  const height = 600;
  const chartJSNodeCanvas = new ChartJSNodeCanvas({
    width,
    height,
    backgroundColour: 'white'
  });

  // Prepare data for visualization
  const syncData = results.sync.dataPoints.map((dp) => ({
    x: dp.timestamp / 1000, // Convert to seconds
    y: dp.resourcesCreated,
  }));

  const bulkData = results.bulk.dataPoints.map((dp) => ({
    x: dp.timestamp / 1000,
    y: dp.resourcesCreated,
  }));

  const resourceType = results.metadata?.resourceType || 'metafields';

  const configuration: any = {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'Sync API',
          data: syncData,
          borderColor: 'rgb(75, 192, 192)',
          backgroundColor: 'rgba(75, 192, 192, 0.2)',
          borderWidth: 2,
          fill: false,
          tension: 0.1
        },
        {
          label: 'Bulk Operations',
          data: bulkData,
          borderColor: 'rgb(255, 99, 132)',
          backgroundColor: 'rgba(255, 99, 132, 0.2)',
          borderWidth: 2,
          fill: false,
          tension: 0.1
        }
      ]
    },
    options: {
      responsive: false,
      plugins: {
        title: {
          display: true,
          text: [
            'Shopify API Performance Comparison',
            `Resource Type: ${resourceType}`,
            '',
            `Sync API: ${results.sync.resourcesCreated.toLocaleString()} resources in ${(results.sync.totalTimeMs / 1000).toFixed(2)}s (${results.sync.resourcesPerSecond.toFixed(2)}/sec)`,
            `Bulk Operations: ${results.bulk.resourcesCreated.toLocaleString()} resources in ${(results.bulk.totalTimeMs / 1000).toFixed(2)}s (${results.bulk.resourcesPerSecond.toFixed(2)}/sec)`
          ],
          font: {
            size: 16
          },
          padding: {
            top: 20,
            bottom: 30
          }
        },
        legend: {
          display: true,
          position: 'top' as const
        }
      },
      scales: {
        x: {
          type: 'linear' as const,
          title: {
            display: true,
            text: 'Time (seconds)',
            font: {
              size: 14
            }
          },
          ticks: {
            callback: function(value: any) {
              return value.toFixed(1) + 's';
            }
          }
        },
        y: {
          type: 'linear' as const,
          title: {
            display: true,
            text: 'Resources Created',
            font: {
              size: 14
            }
          },
          ticks: {
            callback: function(value: any) {
              return value.toLocaleString();
            }
          }
        }
      }
    }
  };

  // Generate chart as PNG buffer
  const buffer = await chartJSNodeCanvas.renderToBuffer(configuration);

  // Save to file
  await writeFile(chartPath, buffer);

  console.log("✓ Chart regenerated successfully:");
  console.log(`  ${chartPath}`);
  console.log("\nMetrics:");
  console.log(`  Sync API: ${results.sync.resourcesCreated.toLocaleString()} resources, ${results.sync.resourcesPerSecond.toFixed(2)}/sec`);
  console.log(`  Bulk Operations: ${results.bulk.resourcesCreated.toLocaleString()} resources, ${results.bulk.resourcesPerSecond.toFixed(2)}/sec`);
}

regenerateChart().catch(console.error);
