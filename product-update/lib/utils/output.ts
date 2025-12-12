/**
 * Output Generation
 *
 * Handles saving metrics to JSON and generating interactive performance charts.
 */

import { writeFile, mkdir } from "node:fs/promises";
import chalk from "chalk";

/**
 * Benchmark metrics with timeline data
 */
export interface BenchmarkMetrics {
  method: "bulk" | "sync";
  startTime: number;
  endTime?: number;
  productsUpdated: number;
  totalProducts: number;
  errors: number;
  throttles: number;
  timeline: Array<{ timestamp: number; productsUpdated: number }>;
  rateLimitCosts?: Array<{ timestamp: number; cumulativeCost: number }>;
}

/**
 * Save metrics to JSON file
 */
export async function saveMetrics(
  outputDir: string,
  bulkMetrics: BenchmarkMetrics,
  syncMetrics: BenchmarkMetrics
): Promise<void> {
  await mkdir(outputDir, { recursive: true });

  const data = {
    bulk: bulkMetrics,
    sync: syncMetrics,
  };

  await writeFile(`${outputDir}/metrics.json`, JSON.stringify(data, null, 2), "utf-8");
}

/**
 * Generate interactive HTML comparison chart
 */
export async function generateChart(
  outputDir: string,
  bulkMetrics: BenchmarkMetrics,
  syncMetrics: BenchmarkMetrics
): Promise<void> {
  await mkdir(outputDir, { recursive: true });

  // Normalize timelines to start at 0
  const overallStartTime = Math.min(bulkMetrics.startTime, syncMetrics.startTime);

  const bulkData = bulkMetrics.timeline.map((point) => ({
    x: (point.timestamp - overallStartTime) / 1000, // Convert to seconds
    y: point.productsUpdated,
  }));

  const syncData = syncMetrics.timeline.map((point) => ({
    x: (point.timestamp - overallStartTime) / 1000, // Convert to seconds
    y: point.productsUpdated,
  }));

  // Calculate performance metrics
  const bulkTime = bulkMetrics.endTime ? (bulkMetrics.endTime - bulkMetrics.startTime) / 1000 : 0;
  const syncTime = syncMetrics.endTime ? (syncMetrics.endTime - syncMetrics.startTime) / 1000 : 0;
  const bulkRate = bulkTime > 0 ? (bulkMetrics.productsUpdated / bulkTime).toFixed(2) : "0";
  const syncRate = syncTime > 0 ? (syncMetrics.productsUpdated / syncTime).toFixed(2) : "0";
  const speedup = syncTime > 0 && bulkTime > 0 ? (syncTime / bulkTime).toFixed(2) : "N/A";

  const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bulk Operations Performance Benchmark</title>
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
      border-radius: 12px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.1);
      padding: 30px;
    }
    h1 {
      color: #333;
      margin-top: 0;
      font-size: 32px;
      border-bottom: 3px solid #36a2eb;
      padding-bottom: 15px;
    }
    .metrics {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
      gap: 20px;
      margin: 30px 0;
    }
    .metric-card {
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
      padding: 20px;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    .metric-card.bulk {
      background: linear-gradient(135deg, #36a2eb 0%, #2980b9 100%);
    }
    .metric-card.sync {
      background: linear-gradient(135deg, #ff6384 0%, #c0392b 100%);
    }
    .metric-card.speedup {
      background: linear-gradient(135deg, #4caf50 0%, #388e3c 100%);
    }
    .metric-label {
      font-size: 14px;
      opacity: 0.9;
      margin-bottom: 8px;
      text-transform: uppercase;
      letter-spacing: 1px;
    }
    .metric-value {
      font-size: 36px;
      font-weight: bold;
      margin: 0;
    }
    .metric-subtitle {
      font-size: 14px;
      opacity: 0.8;
      margin-top: 5px;
    }
    .chart-container {
      position: relative;
      height: 500px;
      margin: 30px 0;
    }
    .note {
      background: #fff3cd;
      border-left: 4px solid #ffc107;
      padding: 15px;
      margin: 20px 0;
      border-radius: 4px;
      color: #856404;
    }
    .footer {
      text-align: center;
      margin-top: 30px;
      padding-top: 20px;
      border-top: 1px solid #e0e0e0;
      color: #666;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>📊 Bulk Operations Performance Benchmark</h1>

    <div class="note">
      <strong>Note:</strong> Synchronous API data is simulated at a rate of 100 products/second for comparison purposes.
    </div>

    <div class="metrics">
      <div class="metric-card bulk">
        <div class="metric-label">Bulk Operations</div>
        <div class="metric-value">${bulkMetrics.productsUpdated.toLocaleString()}</div>
        <div class="metric-subtitle">products in ${bulkTime.toFixed(2)}s (${bulkRate}/sec)</div>
      </div>

      <div class="metric-card sync">
        <div class="metric-label">Synchronous API (Simulated)</div>
        <div class="metric-value">${syncMetrics.productsUpdated.toLocaleString()}</div>
        <div class="metric-subtitle">products in ${syncTime.toFixed(2)}s (${syncRate}/sec)</div>
      </div>

      <div class="metric-card speedup">
        <div class="metric-label">Performance Gain</div>
        <div class="metric-value">${speedup}x</div>
        <div class="metric-subtitle">faster than sync baseline</div>
      </div>
    </div>

    <div class="chart-container">
      <canvas id="performanceChart"></canvas>
    </div>

    <div class="footer">
      Generated ${new Date().toLocaleString()} | Shopify Bulk Operations Sample App
    </div>
  </div>

  <script>
    const ctx = document.getElementById('performanceChart').getContext('2d');

    const chart = new Chart(ctx, {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'Bulk Operations',
            data: ${JSON.stringify(bulkData)},
            borderColor: 'rgb(54, 162, 235)',
            backgroundColor: 'rgba(54, 162, 235, 0.1)',
            tension: 0.1,
            borderWidth: 3,
            pointRadius: 2,
            pointHoverRadius: 6,
          },
          {
            label: 'Synchronous API (Simulated @ 100/s)',
            data: ${JSON.stringify(syncData)},
            borderColor: 'rgb(255, 99, 132)',
            backgroundColor: 'rgba(255, 99, 132, 0.1)',
            tension: 0.1,
            borderWidth: 3,
            pointRadius: 2,
            pointHoverRadius: 6,
            borderDash: [5, 5],
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: 'index',
          intersect: false,
        },
        plugins: {
          title: {
            display: true,
            text: 'Product Updates Over Time',
            font: { size: 18, weight: 'bold' },
            padding: 20,
          },
          legend: {
            display: true,
            position: 'top',
            labels: {
              usePointStyle: true,
              padding: 15,
              font: { size: 14 }
            }
          },
          tooltip: {
            backgroundColor: 'rgba(0, 0, 0, 0.8)',
            titleFont: { size: 14 },
            bodyFont: { size: 13 },
            padding: 12,
            displayColors: true,
            callbacks: {
              label: function(context) {
                return context.dataset.label + ': ' + context.parsed.y.toLocaleString() + ' products';
              }
            }
          }
        },
        scales: {
          x: {
            type: 'linear',
            title: {
              display: true,
              text: 'Time (seconds)',
              font: { size: 14, weight: 'bold' }
            },
            grid: {
              color: 'rgba(0, 0, 0, 0.05)'
            }
          },
          y: {
            title: {
              display: true,
              text: 'Products Updated',
              font: { size: 14, weight: 'bold' }
            },
            beginAtZero: true,
            grid: {
              color: 'rgba(0, 0, 0, 0.05)'
            },
            ticks: {
              callback: function(value) {
                return value.toLocaleString();
              }
            }
          },
        },
      },
    });
  </script>
</body>
</html>`;

  await writeFile(`${outputDir}/comparison.html`, htmlContent, "utf-8");
}


/**
 * Save all outputs (metrics + chart)
 */
export async function saveResults(
  outputDir: string,
  bulkMetrics: BenchmarkMetrics,
  syncMetrics: BenchmarkMetrics
): Promise<void> {
  await Promise.all([
    saveMetrics(outputDir, bulkMetrics, syncMetrics),
    generateChart(outputDir, bulkMetrics, syncMetrics),
  ]);

  console.log(chalk.gray(`\n📊 Results saved to: ${outputDir}`));
  console.log(chalk.gray(`  - metrics.json (raw data)`));
  console.log(chalk.gray(`  - comparison.html (interactive performance chart)\n`));
}
