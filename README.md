# Shopify Bulk Operations Toolkit

A production-ready TypeScript toolkit for working with Shopify's Bulk Operations API, featuring:

1. **Performance Benchmark Tool** - Compare Bulk Operations vs Synchronous API performance with real workloads
2. **Store Copy Tool** - Copy data between Shopify shops using bulk operations

Built with type safety, streaming architecture, and memory-efficient JSONL processing.

## Features

- ✅ **Bulk Operations**: Uses Shopify's bulkOperationRunQuery and bulkOperationRunMutation for efficient large-dataset handling
- ✅ **Streaming Architecture**: Memory-efficient JSONL processing with async iterables
- ✅ **Export Caching**: Save hours on re-runs by reusing cached exports with validation
- ✅ **Resume Capability**: Skip re-export and continue directly to import with `--resume`
- ✅ **ID Translation**: Automatic source → destination ID mapping with referential integrity
- ✅ **Schema-Driven**: Introspects GraphQL schema for field mapping and dependency resolution
- ✅ **Type-Safe**: Full TypeScript with strict mode and discriminated unions
- ✅ **Progress Tracking**: Real-time progress indicators with ora spinners
- ✅ **Validated GraphQL**: All queries validated against Shopify Admin API schema
- ✅ **Debug Mode**: Detailed troubleshooting output with `--debug` flag
- ✅ **Operation Management**: Cancel running bulk operations before starting new ones
- ✅ **Canary Routing**: Test against canary environment with `--canary` flag
- ✅ **Bucket Count Override**: Configure parallel processing buckets with `--bucket-count`
- ✅ **Concurrency Benchmarking**: Compare performance of concurrent vs single bulk operations

## Supported Resources

- **Products** ✅ (with variants, images, metafields, collections)
- **Customers** ✅ (with contact info, tags, and metadata)
- **Orders** 🚧 (read-only, reference)
- **Discounts** 🚧 (planned)
- **Content** 🚧 (pages, blogs, metaobjects)

## Quick Links

- **[Performance Benchmark Tool](#performance-benchmark-tool)** - Compare API performance with real workloads
- **[Store Copy Tool](#store-copy-tool)** - Copy data between shops

## Installation

```bash
# Install dependencies
npm install

# Build TypeScript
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
  "source-shop.myshopify.com": {
    "shop": "source-shop.myshopify.com",
    "accessToken": "shpat_xxxxx"
  },
  "dest-shop.myshopify.com": {
    "shop": "dest-shop.myshopify.com",
    "accessToken": "shpat_yyyyy"
  }
}
```

## Store Copy Tool

Copy data between Shopify shops using bulk operations for efficient large-scale migrations.

### Basic Usage

```bash
# Copy products from one shop to another
npm start -- --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products

# Copy customers
npm start -- --from source-shop.myshopify.com --to dest-shop.myshopify.com --for customers

# Dry run (validate without executing)
npm start -- --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products --dry-run

# Copy multiple resource types
npm start -- --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products,customers
```

### Advanced Features

```bash
# Resume from cached export (skip re-export, saves hours)
npm start -- --from shop-a --to shop-b --for products --resume

# Force fresh export (ignore cache)
npm start -- --from shop-a --to shop-b --for products --force-export

# Cancel any running bulk operations first
npm start -- --from shop-a --to shop-b --for products --cancel-previous-export

# Test against canary environment
npm start -- --from shop-a --to shop-b --for products --canary

# Enable debug logging for troubleshooting
npm start -- --from shop-a --to shop-b --for products --debug

# List all cached exports
npm start -- list-exports
npm start -- list-exports --shop source-shop.myshopify.com
```

### Available Commands

**Main Command**
```bash
npm start -- --from <source-shop> --to <dest-shop> --for <resources> [options]
```

Options:
- `--from <shop>` - Source shop domain (required)
- `--to <shop>` - Destination shop domain (required)
- `--for <resources>` - Comma-separated resource types: products, customers, orders (required)
- `--dry-run` - Validate without executing (default: false)
- `--resume` - Use cached export if available (default: false)
- `--force-export` - Force fresh export, ignore cache (default: false)
- `--cancel-previous-export` - Cancel running operations before starting (default: false)
- `--canary` - Route requests to canary environment (default: false)
- `--debug` - Enable debug logging (default: false)
- `--credentials <path>` - Custom credentials file path

**List Exports Command**
```bash
npm start -- list-exports [--shop <shop>]
```

Lists all cached export operations, optionally filtered by shop domain.

## Performance Benchmark Tool

A comprehensive benchmarking tool for comparing Shopify API performance across different methods and workloads. Supports both **productCreate** and **metafieldsSet** mutations with real workload generation.

### What It Does

- **Compares API Methods**: Bulk Operations vs Synchronous API with real-world workloads
- **Tests Concurrency**: Measures parallelization benefits of 5 concurrent vs 1 single bulk operation
- **Multiple Mutations**: Supports `productCreate` and `metafieldsSet` workloads
- **Visual Output**: Generates performance charts and detailed metrics
- **Production Testing**: Canary routing and bucket count configuration for testing experimental features

### Benchmark Commands

#### Compare Bulk vs Sync APIs

```bash
# Test productCreate mutation (creates 1000 products)
npm run benchmark -- run --shop test-shop.myshopify.com --mutation productCreate --count 1000

# Test metafieldsSet mutation (creates 1000 metafields, 25 per operation)
npm run benchmark -- run --shop test-shop.myshopify.com --mutation metafieldsSet --count 1000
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

#### Concurrency Benchmark

```bash
# Compare 5 concurrent vs 1 single bulk operation
npm run benchmark -- concurrency --shop test-shop.myshopify.com --count 1000
```

Measures the performance improvement from running 5 concurrent bulk operations vs a single operation.

**Options:**
- `--shop <shop>` - Test shop domain (required)
- `--mutation <type>` - Mutation type: `productCreate` or `metafieldsSet` (default: productCreate)
- `--count <number>` - Number of resources to create per test (default: 1000)
- `--bucket-count <number>` - Bucket count for bulk operations (experimental)
- `--canary` - Route to canary environment (default: false)
- `--debug` - Enable debug logging (default: false)
- `--credentials <path>` - Custom credentials file path

#### List Running Operations

```bash
# Show all running bulk operations for a shop
npm run benchmark -- list-running --shop test-shop.myshopify.com
```

Lists all currently running bulk operations to avoid concurrency limit conflicts.

**Options:**
- `--shop <shop>` - Shop domain (required)
- `--canary` - Route to canary environment (default: false)
- `--debug` - Enable debug logging (default: false)
- `--credentials <path>` - Custom credentials file path

### Benchmark Output

Each benchmark run generates:

1. **Console Output**: Real-time progress with timing and throughput metrics
2. **metrics.json**: Raw performance data including:
   - Total time, resources created, errors, throttles
   - Resources per second for each method
   - Time-series data points for visualization
3. **comparison.png**: Performance chart showing resource creation over time for both methods

Example output:
```
✓ Sync API benchmark completed!
  Resources created: 1,000,000
  Total time: 382.63s
  Throughput: 2613.52 resources/sec

✓ Bulk Operations benchmark completed!
  Resources created: 1,000,000
  Total time: 579.63s
  Throughput: 1725.23 resources/sec
```

### Understanding MetafieldsSet Benchmarks

The `metafieldsSet` mutation batches up to 25 metafields per operation:
- `--count 1000` creates 1000 metafields across 40 operations (1000 ÷ 25 = 40)
- Bulk API `objectCount` reports JSONL lines processed (40), but metrics show actual metafields (1000)
- Each operation creates varied metafield types: text, numbers, dates, JSON, ratings, money fields

### Chunking Strategy

For bulk operations, the tool automatically optimizes chunking:
- **Small datasets** (<100MB): Split into 5 chunks to maximize concurrency
- **Large datasets** (>100MB): Split into multiples of 5 chunks (e.g., 700MB → 10 chunks: 5×100MB + 5×40MB)
- Ensures all 5 concurrent operation slots are fully utilized

## Architecture

### Core Modules

```
src/
├── types/           # TypeScript type definitions with discriminated unions
├── lib/             # Core functionality
│   ├── auth.ts                  # Multi-shop authentication with canary routing support
│   ├── bulk-operations.ts       # Bulk query/mutation orchestration + caching
│   ├── bulk-queue-manager.ts    # Concurrent bulk operation queue with chunking
│   ├── export-cache.ts          # Export result caching with validation
│   ├── schema-introspector.ts   # Dependency graph & field analysis
│   ├── id-mapper.ts             # Source → destination ID translation (per shop pair)
│   ├── transformer.ts           # Query → mutation transformation pipeline
│   ├── rate-limiter.ts          # Rate limiting for synchronous API calls
│   ├── benchmark-runner.ts      # Orchestrates benchmark execution
│   └── metrics-collector.ts     # Collects and visualizes benchmark metrics
├── resources/       # Resource-specific handlers
│   ├── products.ts  # Products export/transform/import workflow
│   └── customers.ts # Customers export/transform/import workflow
├── workloads/       # Benchmark workload generators
│   ├── product-workload.ts      # Product creation workload (productCreate)
│   └── metafield-workload.ts    # Metafield creation workload (metafieldsSet)
├── index.ts         # Store copy CLI entry point
└── benchmark.ts     # Benchmark CLI entry point
```

### Data Flow

```
┌─────────────┐
│ Source Shop │ ──── bulkOperationRunQuery ────> [JSONL Stream]
└─────────────┘                                         │
                                                        ▼
                                              ┌──────────────────┐
                                              │  Transformation  │
                                              │   Pipeline       │
                                              │                  │
                                              │ • Flatten edges  │
                                              │ • Strip read-only│
                                              │ • Rename fields  │
                                              │ • Rewrite IDs    │
                                              └──────────────────┘
                                                        │
                                                        ▼
                                              [Transformed JSONL]
                                                        │
                                                        ▼
┌─────────────┐
│  Dest Shop  │ <─── bulkOperationRunMutation ─── [Staged Upload]
└─────────────┘
```

## Technical Details

### Export Caching

Exports are automatically cached to avoid expensive re-exports:

```typescript
// Cache structure
~/.shopify-bulk-operations/
├── exports/
│   └── {shop}/
│       └── {resource}/
│           └── export-{timestamp}.jsonl
└── mappings/
    └── {source-shop}-to-{dest-shop}/
        └── id-mappings.json

// Validation before cache reuse
- Shop match: cache.shop === requestedShop
- Resource match: cache.resourceType === requestedResourceType
- Age check: cache age < 7 days (configurable)
- Non-empty: cache.objectCount > 0
```

### ID Mapping

Source shop global IDs (GIDs) are shop-specific and must be rewritten:

```typescript
// Source: gid://shopify/Product/123 (source shop)
// After import: gid://shopify/Product/456 (dest shop)
// Mapper tracks: 123 → 456 for future references

// Stored per shop pair
~/.shopify-bulk-operations/mappings/shop-a-to-shop-b/id-mappings.json
```

### Transformation Pipeline

Query responses have different structure than mutation inputs:

```typescript
// Query Response (GraphQL edges/node)
{
  products: {
    edges: [
      { node: { id: "...", title: "...", variants: { edges: [...] } } }
    ]
  }
}

// Mutation Input (flattened)
{
  input: {
    title: "...",
    variants: [...]  // Direct array, no edges/node
  }
}
```

### Streaming vs Buffering

All JSONL processing uses async iterables to handle large datasets:

```typescript
// ❌ Bad: Load entire file into memory
const data = await readFile("export.jsonl");
const lines = data.split("\n").map(JSON.parse);

// ✅ Good: Stream line-by-line
for await (const line of streamJSONL(url)) {
  yield transformLine(line);
}
```

## API Scopes Required

- `read_products` - Export products
- `write_products` - Import products
- `read_inventory` - Export inventory data
- `read_customers` - Export customers
- `write_customers` - Import customers

## Limitations

- **JSONL file size**: ~100MB target for optimal performance (Shopify supports larger)
- **Bulk operations timeout**: 24 hours for mutations, 10 days for queries
- **Concurrency limit**: Maximum 5 concurrent bulk operations per shop
- **Orders**: Read-only, cannot be bulk imported (API limitation)

## Troubleshooting

### "No credentials found for shop"

Ensure credentials are configured in `~/.shopify-bulk-operations/credentials.json` or environment variables.

### "Bulk operation failed with status: FAILED"

Check the `partialDataUrl` in the error output for incomplete results. Common causes:
- Missing API scopes
- Query too complex (reduce fields or add filters)
- Timeout (reduce dataset size)

### "GraphQL validation errors"

Queries must use exact field names from the schema. Use `introspect_graphql_schema` to verify field availability.

## Development

```bash
# Type checking
npm run typecheck

# Run tests
npm test

# Build
npm run build
```

## Project Status

### Performance Benchmark Tool ✅
- ✅ Compare Bulk vs Sync API performance with real workloads
- ✅ Support for productCreate and metafieldsSet mutations
- ✅ Concurrent bulk operation queue manager with intelligent chunking
- ✅ Concurrency benchmarking (5 concurrent vs 1 single operation)
- ✅ Visual performance charts with Chart.js
- ✅ Accurate resource counting for batch operations
- ✅ Comprehensive error handling and ID verification
- ✅ Canary routing and bucket count configuration
- ✅ Real-time progress tracking

### Store Copy Tool ✅
- ✅ Complete products copy workflow (variants, images, metafields, collections)
- ✅ Complete customers copy workflow (contact info, tags, metadata)
- ✅ Export caching with validation-gated resume (hours → seconds)
- ✅ ID mapping persisted per shop pair
- ✅ Bulk operation cancellation
- ✅ Debug mode for troubleshooting
- ✅ Type-safe implementation with strict TypeScript
- ✅ Memory-efficient streaming architecture

### Future Enhancements
- Additional workload types (customerCreate, orderEdit)
- Orders, discounts, content resource handlers for store copy
- Integration tests with real shops
- Incremental/differential copy mode
- Webhook-based operation monitoring (vs polling)

## References

- [Shopify Bulk Operations Guide](https://shopify.dev/docs/api/usage/bulk-operations/queries)
- [Bulk Import Documentation](https://shopify.dev/docs/api/usage/bulk-operations/imports)
- [Admin GraphQL API Reference](https://shopify.dev/docs/api/admin-graphql)

## License

MIT
