/**
 * Display Utilities
 *
 * Handles terminal output, progress bars, and results formatting
 * for the benchmark visualization.
 */

import chalk from "chalk";
import ora, { type Ora } from "ora";

/**
 * Benchmark metrics for display
 */
export interface DisplayMetrics {
  method: "bulk" | "sync";
  productsUpdated: number;
  totalProducts: number;
  errors: number;
  throttles: number;
  startTime: number;
  endTime?: number;
}

/**
 * Format time duration in human-readable format
 */
export function formatTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);

  if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}

/**
 * Create ASCII progress bar
 */
export function createProgressBar(current: number, total: number, width: number): string {
  const percent = current / total;
  const filled = Math.floor(percent * width);
  const empty = width - filled;

  return chalk.green("█".repeat(filled)) + chalk.gray("░".repeat(empty));
}

/**
 * Display real-time progress for bulk operations only
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function displayProgress(bulkMetrics: DisplayMetrics, _syncMetrics: DisplayMetrics): string {
  const bulkPercent = ((bulkMetrics.productsUpdated / bulkMetrics.totalProducts) * 100).toFixed(1);

  const bulkBar = createProgressBar(bulkMetrics.productsUpdated, bulkMetrics.totalProducts, 40);

  const bulkElapsed = bulkMetrics.endTime
    ? formatTime(bulkMetrics.endTime - bulkMetrics.startTime)
    : formatTime(Date.now() - bulkMetrics.startTime);

  const rate = bulkMetrics.productsUpdated > 0 && Date.now() > bulkMetrics.startTime
    ? (bulkMetrics.productsUpdated / ((Date.now() - bulkMetrics.startTime) / 1000)).toFixed(1)
    : "0.0";

  return (
    chalk.cyan("Bulk Operations: ") +
    bulkBar +
    ` ${bulkMetrics.productsUpdated}/${bulkMetrics.totalProducts} (${bulkPercent}%) [${bulkElapsed}] ${chalk.gray(`${rate}/s`)}`
  );
}

/**
 * Display final benchmark results
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function displayResults(bulkMetrics: DisplayMetrics, _syncMetrics: DisplayMetrics): void {
  const bulkTime = bulkMetrics.endTime! - bulkMetrics.startTime;
  const bulkRate = bulkMetrics.productsUpdated / (bulkTime / 1000);
  const syncRate = 100; // Simulated baseline rate

  console.log(chalk.bold.cyan("\n📊 Bulk Operations Results\n"));

  console.log(chalk.gray(`  Products/variants updated: ${bulkMetrics.productsUpdated.toLocaleString()}`));
  console.log(chalk.gray(`  Total time:       ${formatTime(bulkTime)}`));
  console.log(chalk.gray(`  Rate:             ${bulkRate.toFixed(2)}/sec`));
  console.log(chalk.gray(`  Errors:           ${bulkMetrics.errors}\n`));

  // Comparison to theoretical sync baseline
  const speedup = bulkRate / syncRate;
  const percentage = ((speedup - 1) * 100).toFixed(1);

  if (speedup > 1) {
    console.log(chalk.bold.green(`⚡ Performance: ${speedup.toFixed(2)}x faster than sync baseline (100/sec)`));
    console.log(chalk.gray(`   That's ${percentage}% faster!\n`));
  } else {
    console.log(chalk.yellow(`⚠️  Performance: ${speedup.toFixed(2)}x vs sync baseline (100/sec)\n`));
  }
}

/**
 * Create and manage progress spinner
 */
export class ProgressSpinner {
  private spinner: Ora;
  private updateInterval?: NodeJS.Timeout;

  constructor() {
    this.spinner = ora("Initializing...");
  }

  /**
   * Start spinner with auto-update
   */
  start(updateFn: () => string, intervalMs: number = 250): void {
    this.spinner.start();
    this.updateInterval = setInterval(() => {
      this.spinner.text = updateFn();
    }, intervalMs);
  }

  /**
   * Stop spinner and show success message
   */
  succeed(message: string): void {
    if (this.updateInterval) {
      clearInterval(this.updateInterval);
    }
    this.spinner.succeed(message);
  }

  /**
   * Stop spinner and show failure message
   */
  fail(message: string): void {
    if (this.updateInterval) {
      clearInterval(this.updateInterval);
    }
    this.spinner.fail(message);
  }

  /**
   * Stop spinner without message
   */
  stop(): void {
    if (this.updateInterval) {
      clearInterval(this.updateInterval);
    }
    this.spinner.stop();
  }
}
