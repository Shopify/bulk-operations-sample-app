# Shopify API Performance Benchmark

This tool benchmarks Shopify's **Bulk Operations API** vs **Synchronous API** for resource creation operations.

## Overview

The benchmark creates identical resources using both API methods and compares:
- **Total execution time**
- **Resources created per second**
- **Error rates**
- **Time-series performance curves**

## Key Differences

### Synchronous API
- **Aggressive adaptive concurrency** (starts at 50, scales 5-200 based on rate limits)
- Exploits burst capacity by starting with high concurrency
- Rate-limited via token bucket algorithm (2000 cost, 100/sec restore)
- Automatically increases 2x when capacity is available (>40%)
- Automatically decreases 0.5x when hitting limits (<10% capacity)
- Adjusts every 500ms for fast response to rate limit feedback
- Best for: Maximum throughput within rate limits

### Bulk Operations API
- Asynchronous, dataset-level operations
- 5 concurrent operations maximum
- Poll-based status monitoring
- Best for: Large-scale data imports/exports

## Usage

```bash
# Build the project
npm run build

# Run benchmark
npm run benchmark -- \
  --shop test-shop.myshopify.com \
  --workload products \
  --count 100 \
  --methods both

# Or use the binary directly
./dist/benchmark.js \
  --shop test-shop.myshopify.com \
  --workload products \
  --count 100 \
  --methods both
```

## Options

| Option | Description | Default |
|--------|-------------|---------|
| `--shop` | Test shop domain | **Required** |
| `--workload` | Workload type: products, customers, orders | `products` |
| `--count` | Resources to create per method | `100` |
| `--methods` | Methods to test: sync, bulk, or both | `both` |
| `--output` | Output directory for results | `./benchmark-results` |
| `--debug` | Enable debug logging | `false` |
| `--credentials` | Path to credentials file | `~/.shopify-store-copy/credentials.json` |

## Output

### Console
```
⚡ Shopify API Performance Benchmark

Shop:        test-shop.myshopify.com
Workload:    products
Count:       100 resources per method
Methods:     Sync + Bulk
Output:      ./benchmark-results

📊 Benchmark Results

Synchronous API:
  Total time:       45230ms
  Resources created: 100
  Rate:             2.21/sec
  Errors:           0

Bulk Operations API:
  Total time:       12450ms
  Resources created: 100
  Rate:             8.03/sec
  Errors:           0

Winner: Bulk Operations
  Bulk Operations was 72.5% faster
```

### Files Generated

**`benchmark-results/metrics.json`**
```json
{
  "sync": {
    "totalTimeMs": 45230,
    "resourcesCreated": 100,
    "resourcesPerSecond": 2.21,
    "errors": 0,
    "dataPoints": [
      { "timestamp": 452, "resourcesCreated": 1, "method": "sync" },
      { "timestamp": 905, "resourcesCreated": 2, "method": "sync" },
      ...
    ]
  },
  "bulk": {
    "totalTimeMs": 12450,
    "resourcesCreated": 100,
    "resourcesPerSecond": 8.03,
    "errors": 0,
    "dataPoints": [...]
  }
}
```

**`benchmark-results/visualize.py`**
- Python script to generate comparison graph
- Requires matplotlib: `pip install matplotlib`
- Run: `cd benchmark-results && python visualize.py`

**`benchmark-results/comparison.png`**
- Time-series graph comparing both methods
- X-axis: Elapsed time (seconds)
- Y-axis: Resources created
- Shows completion rate curves for visual comparison

## Architecture

The benchmark reuses the existing bulk operations infrastructure:

```
BulkOperationManager → Handles staged uploads, polling, 5-concurrent queue
RateLimiter → Token bucket algorithm for sync API throttling
MetricsCollector → Time-series performance tracking
BenchmarkRunner → Coordinates dual-path execution
ProductWorkload → Generates identical test data for both paths
```

## Implementation Details

### Sync API Path (Aggressive Adaptive Concurrency)
1. **Initialization**: Start with concurrency=50 to exploit burst capacity
2. **Operation Queue**: Generate all products as async operations
3. **Adaptive Execution Loop**:
   - Maintain N concurrent operations (N adjusts dynamically)
   - Each operation:
     - Waits for rate limit availability (5 cost estimate - aggressive)
     - Executes `productCreate` mutation
     - Updates shared rate limiter from API response
     - Records metrics after completion
4. **Concurrency Adjustment** (every 500ms):
   - **Increase by 2x** if: >40% capacity available, 3+ consecutive successes
   - **Decrease by 0.5x** if: <10% capacity available, 5+ consecutive throttles
   - **Stable** otherwise
5. **Result**: Hits rate limits hard, then finds equilibrium (typically 30-80 concurrent ops)
6. **Strategy**: "Ask for forgiveness, not permission" - scale up aggressively until throttled

### Bulk Operations Path
1. Generate all products as JSONL
2. Split into 5 equal chunks
3. Upload each chunk to staged URL
4. Start 5 concurrent `bulkOperationRunMutation` operations
5. Poll `currentBulkOperation` every 2 seconds
6. Record metrics on operation completion
7. Aggregate results from all 5 operations

### Fair Comparison Guarantees
- ✅ Identical product data for both methods
- ✅ Same shop and credentials
- ✅ Both methods create real resources (not mocked)
- ✅ Both methods maximize concurrency within constraints:
  - **Sync API**: Adaptive concurrency (1-50, auto-adjusts to rate limits)
  - **Bulk Ops**: 5 concurrent operations (Shopify's hard limit)
- ✅ Rate limiting accounts for actual API costs
- ✅ Adaptive algorithm finds optimal throughput for sync API
- ✅ Error handling and retry logic for both paths

## Example Scenarios

### Small batch (10-50 resources)
Sync API may be competitive due to bulk operation startup overhead.

### Medium batch (100-500 resources)
Bulk ops typically 3-5x faster due to parallelization.

### Large batch (1000+ resources)
Bulk ops significantly faster (5-10x) as concurrency advantage scales.

## Notes

- Benchmark creates REAL resources in your shop - cleanup may be needed
- Results depend on network latency, shop load, and Shopify infrastructure
- Bulk operations have ~2 second polling interval minimum
- Rate limiter uses conservative estimates; actual costs may vary
- First run may be slower due to cold starts and authentication

## Cleanup

After benchmarking, you may want to delete test resources:

```bash
# Export product IDs created during benchmark
# (Product titles contain "Benchmark Product" pattern)

# Then delete via Admin UI or use bulk delete mutation
```

## Troubleshooting

**"No running bulk operations found" but operations seem stuck**
- Wait 2-5 minutes for Shopify to clear previous operations
- Use `--cancel-previous-export` flag (for store-copy tool only)

**Rate limiting errors despite throttling**
- The rate limiter uses estimates; actual costs vary by query complexity
- Increase wait times in RateLimiter config if needed

**Bulk operations show 0 resources created**
- Check staged upload was successful
- Verify JSONL format is correct (one object per line)
- Enable `--debug` to see detailed operation status

**Visualization script fails**
- Install matplotlib: `pip install matplotlib`
- Python 3.6+ required
- Check metrics.json exists and has valid data
