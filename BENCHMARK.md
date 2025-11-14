# Shopify API Performance Benchmark Tool

A comprehensive benchmarking tool for comparing Shopify API performance across different methods and workloads.

## Overview

The benchmark tool compares **Bulk Operations API** vs **Synchronous API** for resource creation operations, with support for multiple mutation types and real workload generation.

### What It Measures

- **Total execution time** - Complete time from start to finish
- **Resources created per second** - Throughput metrics
- **Error rates** - Failed operations and user errors
- **Time-series performance** - Resource creation over time
- **Concurrency benefits** - 5 concurrent vs 1 single bulk operation

## Supported Mutations

### 1. productCreate
Creates full product resources with titles, descriptions, and variants.
- **Use case**: Testing product catalog imports
- **Count**: Number of products to create

### 2. metafieldsSet
Creates metafields with up to 25 metafields per operation.
- **Use case**: Testing high-throughput metafield operations
- **Count**: Number of metafields to create (batched into operations of 25)
- **Types**: Varied metafield types (text, numbers, dates, JSON, ratings, money)

## Commands

### Run Benchmark (Compare Bulk vs Sync)

```bash
# Test productCreate mutation
npm run benchmark -- run \
  --shop test-shop.myshopify.com \
  --mutation productCreate \
  --count 1000

# Test metafieldsSet mutation
npm run benchmark -- run \
  --shop test-shop.myshopify.com \
  --mutation metafieldsSet \
  --count 1000
```

**Options:**
- `--shop <shop>` - Test shop domain (required)
- `--mutation <type>` - Mutation type: `productCreate` or `metafieldsSet` (default: productCreate)
- `--count <number>` - Number of resources to create per method (default: 100)
- `--methods <methods>` - Methods to test: `sync`, `bulk`, or `both` (default: both)
- `--output <path>` - Output directory for results (default: ./benchmark-results)
- `--bucket-count <number>` - Bucket count for bulk operations (experimental, for Shopify staff)
- `--canary` - Route to canary environment (default: false)
- `--debug` - Enable debug logging (default: false)
- `--credentials <path>` - Custom credentials file path

### Concurrency Benchmark

```bash
# Compare 5 concurrent vs 1 single bulk operation
npm run benchmark -- concurrency \
  --shop test-shop.myshopify.com \
  --count 1000
```

Measures the performance improvement from running 5 concurrent bulk operations vs a single operation.

**Options:**
- `--shop <shop>` - Test shop domain (required)
- `--mutation <type>` - Mutation type: `productCreate` or `metafieldsSet` (default: productCreate)
- `--count <number>` - Number of resources to create per test (default: 1000)
- `--bucket-count <number>` - Bucket count for bulk operations (experimental)
- `--canary` - Route to canary environment (default: false)
- `--debug` - Enable debug logging (default: false)

### List Running Operations

```bash
# Show all running bulk operations
npm run benchmark -- list-running \
  --shop test-shop.myshopify.com
```

Lists all currently running bulk operations for a shop to avoid concurrency conflicts.

## Output

### Console Output

```
⚡ Shopify API Performance Benchmark

Configuration:
  Shop:     test-shop.myshopify.com
  Mutation: metafieldsSet
  Count:    1,000 resources per method
  Methods:  Sync + Bulk
  Output:   ./benchmark-results

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📊 Sync API Benchmark
✓ Created 1,000,000 metafields
✓ Completed in 382.63s (2613.52 resources/sec)
  Errors: 1

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📊 Bulk Operations Benchmark
✓ Created 1,000,000 metafields
✓ Completed in 579.63s (1725.23 resources/sec)
  Errors: 0

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

🏆 Winner: Sync API
  34% faster than Bulk Operations
```

### Generated Files

#### `benchmark-results/metrics.json`
Raw performance data with time-series points:

```json
{
  "sync": {
    "totalTimeMs": 382625,
    "resourcesCreated": 1000000,
    "resourcesPerSecond": 2613.52,
    "errors": 1,
    "throttles": 239,
    "dataPoints": [
      { "timestamp": 2710, "resourcesCreated": 5000, "method": "sync" },
      { "timestamp": 3205, "resourcesCreated": 10000, "method": "sync" },
      ...
    ]
  },
  "bulk": {
    "totalTimeMs": 579633,
    "resourcesCreated": 1000000,
    "resourcesPerSecond": 1725.23,
    "errors": 0,
    "dataPoints": [...]
  }
}
```

#### `benchmark-results/comparison.png`
Visual performance chart showing:
- Resource creation over time for both methods
- Title with resource type and summary statistics
- Time (seconds) on X-axis
- Resources created on Y-axis

Generated automatically using Chart.js with no external dependencies.

## API Method Details

### Synchronous API (GraphQL Mutations)
- Sequential execution with adaptive rate limiting
- Exploits Shopify's token bucket rate limiter (2000 cost, 100/sec restore)
- Automatically backs off when throttled
- Best for: Real-time single-record operations, immediate feedback

**Implementation:**
1. Generate workload operations
2. Execute mutations sequentially with rate limiting
3. Wait for rate limit capacity before each operation
4. Verify response has no errors and includes IDs
5. Record metrics after each successful operation

### Bulk Operations API
- Asynchronous, dataset-level operations
- 5 concurrent operations maximum (Shopify limit)
- JSONL-based batch processing
- Poll-based status monitoring
- Best for: Large-scale data imports/exports

**Implementation:**
1. Generate workload as JSONL
2. Chunk data for optimal concurrency:
   - Small datasets (<100MB): 5 chunks to maximize parallelism
   - Large datasets (>100MB): Multiples of 5 chunks (e.g., 700MB → 10 chunks)
3. Upload each chunk to staged URL
4. Start concurrent `bulkOperationRunMutation` operations
5. Poll status every 5 seconds
6. Record metrics on completion
7. Aggregate results from all operations

## Understanding MetafieldsSet Benchmarks

The `metafieldsSet` mutation batches up to 25 metafields per operation:

- `--count 1000` creates **1000 metafields** across **40 operations** (1000 ÷ 25 = 40)
- Bulk API returns `objectCount` of JSONL lines (40), but tool reports actual metafields (1000)
- Each operation creates varied metafield types for realistic workload

**Metafield Types Generated:**
- Text: single_line_text_field, multi_line_text_field
- Numbers: number_decimal, number_integer
- Dates: date fields with random past/future dates
- Booleans: true/false flags
- JSON: structured data objects
- Ratings: scale-based rating values
- Money: amount + currency code

## Fair Comparison Guarantees

- ✅ Identical workload data for both methods
- ✅ Same shop and credentials
- ✅ Both methods create real resources (not mocked)
- ✅ Error handling with ID verification
- ✅ Accurate resource counting for batch operations
- ✅ Both methods maximize throughput within constraints:
  - **Sync API**: Sequential with rate limiting
  - **Bulk Ops**: 5 concurrent operations (Shopify's limit)

## Architecture

```
BenchmarkRunner
├── MetricsCollector → Time-series tracking + Chart.js visualization
├── BulkQueueManager → Concurrent queue with intelligent chunking
├── RateLimiter → Token bucket for sync API throttling
├── ProductWorkload → Generates productCreate operations
└── MetafieldWorkload → Generates metafieldsSet operations
```

## Expected Performance Patterns

### Small Datasets (100-500 resources)
- Sync API competitive or faster due to bulk operation startup overhead
- Best for: Quick operations, immediate feedback

### Medium Datasets (1,000-5,000 resources)
- Results vary based on mutation type and network conditions
- Bulk ops show benefits with optimal chunking

### Large Datasets (10,000+ resources)
- Bulk ops significantly faster as concurrency advantage scales
- Best for: Catalog imports, mass data migrations

## Notes

- **Real Resources**: Benchmark creates REAL resources in your shop - cleanup may be needed
- **Network Dependent**: Results vary based on network latency and Shopify infrastructure
- **Rate Limiting**: Sync API automatically backs off when throttled
- **Chunking**: Bulk operations automatically optimize chunk size for concurrency
- **ID Verification**: All created resources verified with IDs to ensure success

## Troubleshooting

### "No running bulk operations found" but operations seem stuck
Wait 2-5 minutes for Shopify to clear previous operations, or use the `list-running` command to check status.

### Rate limiting errors in sync API
This is expected behavior - the tool will automatically back off and continue. Enable `--debug` to see rate limit details.

### Bulk operations show incorrect resource counts
For metafieldsSet, ensure you're looking at the corrected count (metafields, not operations). The tool automatically multiplies by 25 for metafieldsSet.

### Benchmark runs too slowly
- Reduce `--count` for faster testing
- Use `--methods sync` or `--methods bulk` to test only one method
- Check for network latency issues

### Chart not generated
Ensure Chart.js dependencies are installed: `npm install chartjs-node-canvas chart.js`

## Cleanup

After benchmarking, delete test resources:

```bash
# For productCreate: Products with titles starting with "Benchmark Product"
# For metafieldsSet: Metafields with namespaces like "product_details", "measurements", etc.

# Delete via Shopify Admin UI or use bulk delete operations
```

## Advanced Features

### Canary Routing
Test against Shopify's canary environment:
```bash
npm run benchmark -- run --shop test-shop.myshopify.com --canary
```

### Bucket Count Configuration
For Shopify staff testing parallel processing:
```bash
npm run benchmark -- run --shop test-shop.myshopify.com --bucket-count 10
```

This sets the `X-Bulk-Mutation-Bucket-Count` header for experimental bulk operation tuning.
