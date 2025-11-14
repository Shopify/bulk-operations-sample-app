# Shopify Bulk Operations Benchmark

A production-ready TypeScript benchmarking tool for comparing Shopify's **Bulk Operations API** vs **Synchronous API** performance with real workloads.

## Features

- ✅ **Multiple Mutations**: Test `productCreate` and `metafieldsSet` workloads
- ✅ **Real Workload Generation**: Creates realistic test data with varied field types
- ✅ **Bulk vs Sync Comparison**: Side-by-side performance metrics
- ✅ **Concurrency Testing**: Compare 5 concurrent vs 1 single bulk operation
- ✅ **Visual Performance Charts**: Automatic Chart.js visualization
- ✅ **Accurate Resource Counting**: Proper handling of batch operations (25 metafields per operation)
- ✅ **Intelligent Chunking**: Automatic optimization for 5 concurrent operation slots
- ✅ **Error Handling**: Comprehensive validation with ID verification
- ✅ **Canary Routing**: Test experimental Shopify features
- ✅ **Type-Safe**: Strict TypeScript with full type coverage

## Quick Start

```bash
# Install dependencies
npm install

# Build TypeScript
npm run build

# Run a benchmark
npm run benchmark -- run \
  --shop test-shop.myshopify.com \
  --mutation metafieldsSet \
  --count 1000
```

## Installation

### Prerequisites
- Node.js 20+ installed
- Shopify shop with Admin API access
- Admin API access token with required scopes

### Setup

```bash
# Clone and install
git clone <repo-url>
cd bulk-operations-sample-app
npm install
npm run build
```

## Configuration

### Option 1: Environment Variables

```bash
export SOURCE_SHOP_TOKEN="shpat_xxxxx"
export DEST_SHOP_TOKEN="shpat_yyyyy"
```

### Option 2: Credentials File

Create `~/.shopify-bulk-operations/credentials.json`:

```json
{
  "test-shop.myshopify.com": {
    "shop": "test-shop.myshopify.com",
    "accessToken": "shpat_xxxxx"
  }
}
```

## Usage

### Compare Bulk vs Sync APIs

Test different mutation types to understand performance characteristics:

```bash
# Test productCreate (creates full product resources)
npm run benchmark -- run \
  --shop test-shop.myshopify.com \
  --mutation productCreate \
  --count 1000

# Test metafieldsSet (creates metafields, 25 per operation)
npm run benchmark -- run \
  --shop test-shop.myshopify.com \
  --mutation metafieldsSet \
  --count 1000

# Test only one method
npm run benchmark -- run \
  --shop test-shop.myshopify.com \
  --mutation metafieldsSet \
  --count 1000 \
  --methods bulk
```

**Options:**
- `--shop <shop>` - Test shop domain (required)
- `--mutation <type>` - `productCreate` or `metafieldsSet` (default: productCreate)
- `--count <number>` - Resources to create per method (default: 100)
- `--methods <methods>` - `sync`, `bulk`, or `both` (default: both)
- `--output <path>` - Output directory (default: ./benchmark-results)
- `--bucket-count <number>` - Bucket count for bulk operations (experimental)
- `--canary` - Route to canary environment
- `--debug` - Enable debug logging
- `--credentials <path>` - Custom credentials file path

### Concurrency Benchmark

Compare 5 concurrent bulk operations vs 1 single operation:

```bash
npm run benchmark -- concurrency \
  --shop test-shop.myshopify.com \
  --count 1000
```

**Options:**
- `--shop <shop>` - Test shop domain (required)
- `--mutation <type>` - Mutation type (default: productCreate)
- `--count <number>` - Resources per test (default: 1000)
- `--bucket-count <number>` - Bucket count (experimental)
- `--canary` - Route to canary environment
- `--debug` - Enable debug logging

### List Running Operations

Show all currently running bulk operations:

```bash
npm run benchmark -- list-running \
  --shop test-shop.myshopify.com
```

## Output

### Console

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

**`benchmark-results/metrics.json`** - Raw performance data:
```json
{
  "sync": {
    "totalTimeMs": 382625,
    "resourcesCreated": 1000000,
    "resourcesPerSecond": 2613.52,
    "errors": 1,
    "throttles": 239,
    "dataPoints": [...]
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

**`benchmark-results/comparison.png`** - Visual performance chart showing resource creation over time

## Supported Mutations

### productCreate
Creates full product resources with titles, descriptions, and variants.
- **Count parameter**: Number of products to create
- **Use case**: Testing product catalog imports

### metafieldsSet
Creates metafields with up to 25 metafields per operation.
- **Count parameter**: Number of metafields to create (batched into operations of 25)
- **Metafield types**: Text, numbers, dates, booleans, JSON, ratings, money
- **Use case**: Testing high-throughput metafield operations

**Example**: `--count 1000` with metafieldsSet creates:
- 1000 total metafields
- 40 operations (1000 ÷ 25 = 40)
- Bulk API reports 40 JSONL lines processed, tool reports 1000 metafields created

## How It Works

### Synchronous API
- Sequential execution with adaptive rate limiting
- Token bucket rate limiter (2000 cost, 100/sec restore)
- Automatically backs off when throttled
- Verifies each response has no errors and includes IDs
- Best for: Real-time operations, immediate feedback

### Bulk Operations API
- Asynchronous, dataset-level operations
- 5 concurrent operations maximum (Shopify limit)
- JSONL-based batch processing
- Poll-based status monitoring (every 5 seconds)
- Intelligent chunking:
  - **Small datasets** (<100MB): 5 chunks to maximize parallelism
  - **Large datasets** (>100MB): Multiples of 5 chunks (e.g., 700MB → 10 chunks: 5×100MB + 5×40MB)
- Best for: Large-scale imports, bulk data operations

## Architecture

```
src/
├── benchmark.ts              # CLI entry point
├── lib/
│   ├── auth.ts               # Multi-shop authentication
│   ├── bulk-operations.ts    # Bulk mutation orchestration
│   ├── bulk-queue-manager.ts # Concurrent queue with chunking
│   ├── rate-limiter.ts       # Token bucket for sync API
│   ├── benchmark-runner.ts   # Orchestrates benchmark execution
│   └── metrics-collector.ts  # Metrics tracking + Chart.js visualization
├── workloads/
│   ├── product-workload.ts   # productCreate workload generator
│   └── metafield-workload.ts # metafieldsSet workload generator
└── types/
    └── index.ts              # TypeScript type definitions
```

## API Scopes Required

- `write_products` - For productCreate mutations
- `write_metafields` - For metafieldsSet mutations

## Performance Patterns

### Small Datasets (100-500 resources)
- Sync API often competitive or faster
- Bulk operation startup overhead significant
- Best for: Quick operations

### Medium Datasets (1,000-5,000 resources)
- Results vary by mutation type and network
- Bulk ops show benefits with optimal chunking
- Best for: Moderate data operations

### Large Datasets (10,000+ resources)
- Bulk ops significantly faster
- Concurrency advantage scales linearly
- Best for: Catalog imports, mass migrations

## Troubleshooting

### "No credentials found for shop"
Configure credentials in `~/.shopify-bulk-operations/credentials.json` or environment variables.

### Rate limiting in sync API
This is expected behavior - the tool automatically backs off. Enable `--debug` to see details.

### Incorrect resource counts for metafieldsSet
The tool automatically multiplies by 25 for metafieldsSet (JSONL lines × 25 = metafields).

### Bulk operations seem stuck
Wait 2-5 minutes for Shopify to clear previous operations, or use `list-running` command.

### Chart not generated
Ensure dependencies are installed: `npm install chartjs-node-canvas chart.js`

## Cleanup

Benchmarks create REAL resources in your shop:

```bash
# productCreate: Products with titles starting with "Benchmark Product"
# metafieldsSet: Metafields with namespaces like "product_details", "measurements", etc.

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

## Development

```bash
# Type checking
npm run typecheck

# Build
npm run build

# Run in development mode
npm run dev -- run --shop test-shop.myshopify.com --count 100
```

## References

- [Shopify Bulk Operations Guide](https://shopify.dev/docs/api/usage/bulk-operations/queries)
- [Bulk Import Documentation](https://shopify.dev/docs/api/usage/bulk-operations/imports)
- [Admin GraphQL API Reference](https://shopify.dev/docs/api/admin-graphql)

## License

MIT
