/**
 * Rate limiter for Shopify Synchronous API
 * Implements token bucket algorithm with cost-based throttling and adaptive concurrency
 */

export interface RateLimitConfig {
  maxCost: number; // Maximum cost available (default: 2000 for GraphQL)
  restoreRate: number; // Cost restored per second (default: 100)
  minCost: number; // Minimum cost to proceed (default: 10)
}

/**
 * Token bucket rate limiter for Shopify API with adaptive concurrency
 * Shopify GraphQL API uses a cost-based rate limit:
 * - Each query has a cost (calculated by Shopify)
 * - Max cost: 2000 points
 * - Restore rate: 100 points/second
 *
 * Adaptive concurrency:
 * - Tracks rate limit pressure
 * - Suggests increasing/decreasing concurrency based on available capacity
 */
export class RateLimiter {
  private availableCost: number;
  private readonly maxCost: number;
  private readonly restoreRate: number;
  private readonly minCost: number;
  private lastRestoreTime: number;

  // Adaptive concurrency tracking
  private consecutiveThrottles = 0;
  private consecutiveSuccess = 0;
  private lastThrottleTime: number | null = null;

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.maxCost = config.maxCost ?? 2000;
    this.restoreRate = config.restoreRate ?? 100;
    this.minCost = config.minCost ?? 10;
    this.availableCost = this.maxCost;
    this.lastRestoreTime = Date.now();
  }

  /**
   * Restore cost based on elapsed time
   */
  private restore(): void {
    const now = Date.now();
    const elapsedSeconds = (now - this.lastRestoreTime) / 1000;
    const restoredCost = elapsedSeconds * this.restoreRate;

    this.availableCost = Math.min(this.maxCost, this.availableCost + restoredCost);
    this.lastRestoreTime = now;
  }

  /**
   * Wait until enough cost is available for the operation
   * @param estimatedCost - Estimated cost of the operation
   */
  async wait(estimatedCost: number): Promise<void> {
    this.restore();

    // If we don't have enough cost, calculate wait time
    if (this.availableCost < estimatedCost) {
      const deficit = estimatedCost - this.availableCost;
      const waitTimeMs = (deficit / this.restoreRate) * 1000;

      // Track that we're being throttled
      this.consecutiveThrottles++;
      this.consecutiveSuccess = 0;
      this.lastThrottleTime = Date.now();

      // Notify about rate limit hit
      if (this.onRateLimitCallback) {
        const utilizationPercent = (this.availableCost / this.maxCost) * 100;
        this.onRateLimitCallback(utilizationPercent, true);
      }

      // Wait for cost to restore
      await new Promise((resolve) => setTimeout(resolve, waitTimeMs));
      this.restore();
    } else {
      // We had capacity available
      const utilizationPercent = (this.availableCost / this.maxCost) * 100;
      if (utilizationPercent > 10) {
        this.consecutiveSuccess++;
        this.consecutiveThrottles = 0;
      }
    }

    // Consume the cost
    this.availableCost = Math.max(0, this.availableCost - estimatedCost);
  }

  private onRateLimitCallback?: (utilizationPercent: number, isThrottled: boolean) => void;

  /**
   * Set callback for rate limit events
   */
  onRateLimit(callback: (utilizationPercent: number, isThrottled: boolean) => void): void {
    this.onRateLimitCallback = callback;
  }

  /**
   * Update available cost based on actual API response
   * Shopify returns throttle status in extensions
   */
  private updateCallCount = 0;

  updateFromResponse(throttleStatus?: {
    currentlyAvailable?: number;
    restoreRate?: number;
    maximumAvailable?: number;
  }): void {
    this.updateCallCount++;

    if (throttleStatus?.currentlyAvailable !== undefined) {
      this.availableCost = throttleStatus.currentlyAvailable;
      this.lastRestoreTime = Date.now();

      // Track throttle pressure for adaptive concurrency
      const utilizationPercent = (this.availableCost / this.maxCost) * 100;

      if (utilizationPercent < 5) {
        // Extremely low available capacity - hitting limits hard
        this.consecutiveThrottles++;
        this.consecutiveSuccess = 0;
        this.lastThrottleTime = Date.now();

        // Notify about rate limit hit
        if (this.onRateLimitCallback) {
          this.onRateLimitCallback(utilizationPercent, true);
        }
      } else if (utilizationPercent > 30) {
        // Good available capacity - room to grow
        this.consecutiveSuccess++;
        this.consecutiveThrottles = 0;
      } else {
        // Moderate capacity - stable
        this.consecutiveThrottles = Math.max(0, this.consecutiveThrottles - 1);
        this.consecutiveSuccess = Math.max(0, this.consecutiveSuccess - 1);
      }
    }
  }

  /**
   * Check if concurrency should be adjusted
   * Returns: "increase", "decrease", or "stable"
   */
  getConcurrencySignal(): "increase" | "decrease" | "stable" {
    // If we've been throttled heavily (10+ times in a row), decrease concurrency
    if (this.consecutiveThrottles >= 10) {
      return "decrease";
    }

    // Signal to increase if we haven't been throttled recently
    // The actual cooldown timing is handled by the benchmark runner
    if (this.lastThrottleTime !== null) {
      // We've been throttled before - be cautious, wait 1 second since last throttle
      if (Date.now() - this.lastThrottleTime > 1000) {
        return "increase";
      }
    } else {
      // Never been throttled - signal increase (cooldown handled by runner)
      return "increase";
    }

    return "stable";
  }

  /**
   * Reset adaptive concurrency tracking after a concurrency adjustment
   */
  resetAdaptiveTracking(): void {
    this.consecutiveThrottles = 0;
    this.consecutiveSuccess = 0;
  }

  /**
   * Get current available cost
   */
  getAvailableCost(): number {
    this.restore();
    return this.availableCost;
  }

  /**
   * Get current rate limit utilization as percentage (0-100)
   */
  getUtilizationPercent(): number {
    this.restore();
    return (this.availableCost / this.maxCost) * 100;
  }

  /**
   * Get throttle tracking state for debugging
   */
  getThrottleState(): { consecutiveThrottles: number; consecutiveSuccess: number; updateCallCount: number } {
    return {
      consecutiveThrottles: this.consecutiveThrottles,
      consecutiveSuccess: this.consecutiveSuccess,
      updateCallCount: this.updateCallCount
    };
  }

  /**
   * Check if we can proceed with an operation
   */
  canProceed(estimatedCost: number): boolean {
    this.restore();
    return this.availableCost >= Math.max(estimatedCost, this.minCost);
  }

  /**
   * Get time until specific cost is available (in ms)
   */
  getWaitTime(requiredCost: number): number {
    this.restore();

    if (this.availableCost >= requiredCost) {
      return 0;
    }

    const deficit = requiredCost - this.availableCost;
    return (deficit / this.restoreRate) * 1000;
  }
}
