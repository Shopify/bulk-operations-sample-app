# Product Update Performance Benchmark

A CLI tool that demonstrates the performance advantages of Shopify's **Bulk Operations API** over traditional synchronous API calls for updating products and variants at scale.

## Overview

This benchmark provides a complete workflow for testing Shopify's Bulk Operations API:
1. **Generate** synthetic product data with variants and options (with unique benchmark tags)
2. **Upload** products to your store using bulk operations
3. **Benchmark** product updates (tags + metafields) OR variant updates (price adjustments) at scale
4. **Delete** test products after testing (isolated by benchmark tag)

The tool demonstrates real-world performance differences between bulk operations and traditional API calls, with **automatic test data isolation** to protect existing store data.

---

## 🆕 Key Features

### Test Data Isolation
All generated products are automatically tagged with a unique identifier (e.g., `benchmark-1733341234567`). This ensures:
- ✅ **Safe testing** - benchmark operations only affect test data, not existing products
- ✅ **Easy cleanup** - delete only test products, preserving production data
- ✅ **Clear tracking** - each test run has a unique timestamp-based tag

### Exact Product Counts
When you specify `--products 1000`, you get **exactly 1000 products**, not an approximation.

### Variant Price Updates
Benchmark variant price adjustments using `productVariantsBulkUpdate` for large-scale price changes.

---

## Why Bulk Operations? Understanding Rate Limit Savings

One advantage of Shopify's Bulk Operations API is the **massive reduction in rate limit consumption**. Here's why this matters:

### Shopify API Rate Limits

**Standard Shopify Store:**
- **Bucket capacity**: 1,000 rate limit points maximum
- **Restore rate**: 50 points per second
- **Cost per mutation**: ~10 points for each mutation call

### The Synchronous Approach Problem

When updating products using traditional GraphQL mutations:
- Each `productUpdate` mutation costs **10 rate limit points**
- Updating 5,000 products = **50,000 points** required
- With only 1,000 point capacity and 50 points/sec restore rate:
  - Takes several minutes due to limited concurrency (constrained by rate bucket refill)
  - Requires complex throttle handling and exponential backoff
  - Risk of hitting rate limits and getting throttled

### The Bulk Operations Advantage

Bulk operations bypass rate limits for data processing:
- **Starting the operation**: ~10 points (single `bulkOperationRunMutation` call)
- **Polling for status**: ~3 points per poll (every 2 seconds)
- **Data processing**: NOT rate limited (Shopify processes asynchronously)
- **Total for 5,000 products**: ~70 points (10 start + ~20 polls × 3 points)

**Result**: **99.86% reduction** in rate limit points (70 vs 50,000)

---

## Prerequisites

- **Node.js** >= 20.0.0
- **Shopify development store** (recommended for testing)
- **Admin API access token** with `read_products` and `write_products` scopes
- **npm** for package management

---

## Setup

### Step 1: Create Admin API Access Token

1. Go to your Shopify Admin → **Settings** → **Apps and sales channels**
2. Click **Develop apps**
3. Click **Create an app** (or select an existing custom app)
4. Name it (e.g., "Product Update Benchmark")
5. Go to **Configuration** tab
6. Under **Admin API access scopes**, select:
   - `read_products`
   - `write_products`
7. Click **Save**
8. Click **Install app**
9. Copy the **Admin API access token** (starts with `shpat_`)

### Step 2: Configure Credentials

Create a `credentials.json` file in the `product-update` directory:

```bash
cd product-update
cp credentials.example.json credentials.json
```

Edit `credentials.json` with your shop credentials:

```json
{
  "example-your-shop.myshopify.com": {
    "shop": "example-your-shop.myshopify.com",
    "accessToken": "shpat_YOUR_ACCESS_TOKEN_HERE",
    "apiVersion": "2026-01"
  }
}
```

**Replace:**
- `example-your-shop.myshopify.com` → Your actual shop domain
- `shpat_YOUR_ACCESS_TOKEN_HERE` → Your Admin API access token

### Step 3: Install Dependencies

```bash
npm install
```

---

## Quick Start

Run all commands in sequence to see the complete workflow:

```bash
# 1. Prepare: Generate and upload exactly 1000 products with unique tag
npm run prepare-benchmark -- --shop your-shop.myshopify.com --products 1000

# 2. Benchmark: Update products with tags and metafields
npm run benchmark -- --shop your-shop.myshopify.com

# 3. View Results
open benchmark-results/comparison.html

# 4. Delete: Remove test products only (preserves existing products)
npm run delete-all -- --shop your-shop.myshopify.com --yes
```

---

## The Three Core Commands

### 1. Prepare (`npm run prepare-benchmark`)

Generates synthetic product data with a **unique benchmark tag**, uploads to your store via bulk operations, and extracts product IDs for benchmarking.

**What it does:**
- Generates a unique benchmark tag (e.g., `benchmark-1733341234567`)
- Tags all generated products for easy identification and cleanup
- Creates products with variants (3 colors × 3 sizes = 9 variants each), options, and metafields
- Uploads products using concurrent `bulkOperationRunMutation` calls (5 parallel by default)
- Uses bucket count optimization (25 by default) for faster processing
- Extracts **only tagged products** and saves IDs to `data/product_ids.txt`
- Saves benchmark tag to `data/benchmark-tag.txt` for later use
- Creates reproducible, isolated benchmark environment

**Basic Usage:**
```bash
# Generate exactly 1000 products
npm run prepare-benchmark -- --shop your-shop.myshopify.com --products 1000
```

**Options:**
- `--shop <shop>` (required): Your Shopify store domain
- `--products <count>`: **Exact** number of products to create (default: 1000)
- `--size <mb>`: Dataset size in MB (approximate product count, overrides --products)
- `--max-concurrent <number>`: Max concurrent bulk operations (1-5, default: 5)
- `--bucket-count <number>`: Bucket count for speed optimization (default: 25)
- `--skip-cleanup`: Keep temporary dataset file after upload
- `--credentials <path>`: Custom credentials file path
- `--debug`: Enable debug logging

**Examples:**
```bash
# Create exactly 5000 products (uses defaults: 5 concurrent ops, bucket count 25)
npm run prepare-benchmark -- --shop your-shop.myshopify.com --products 5000

# Create dataset by size (~300,000 products for 500 MB)
npm run prepare-benchmark -- --shop your-shop.myshopify.com --size 500

# Single operation mode (slower, but works on all stores)
npm run prepare-benchmark -- --shop your-shop.myshopify.com --products 1000 --max-concurrent 1

# Create with debug logging
npm run prepare-benchmark -- --shop your-shop.myshopify.com --products 100 --debug
```

**Output:**
- Creates products in your Shopify store (each tagged with unique benchmark ID)
- Saves product IDs to `data/product_ids.txt`
- Saves benchmark tag to `data/benchmark-tag.txt`
- Shows progress with exact count: `"1000 / 1000 (100%)"`

**Important:** The benchmark tag ensures all subsequent operations (benchmark, delete) only affect test data, not existing products in your store.

---

### 2. Benchmark (`npm run benchmark`)

Benchmarks bulk operations performance by updating products **or** variants at scale.

#### Product Updates Mode (Default)

Updates products with customizable tags and metafields:
- **Tag**: Configurable via `--tag` flag (default: `flash-sale-2025`)
- **Metafield**: `custom.sale_active = "true"` (optional, enabled by default)

**Basic Usage:**
```bash
# Default: adds "flash-sale-2025" tag + custom.sale_active metafield
npm run benchmark -- --shop your-shop.myshopify.com

# Custom tag name
npm run benchmark -- --shop your-shop.myshopify.com --tag "winter-sale-2025"

# Only add tag (skip metafield)
npm run benchmark -- --shop your-shop.myshopify.com --tag "clearance-2025" --no-metafield
```

#### Variant Updates Mode

Updates all variant prices with percentage adjustments using `productVariantsBulkUpdate`:
- **Price adjustment**: +10% increase (configurable)

**Usage:**
```bash
npm run benchmark -- --shop your-shop.myshopify.com --update-variants
```

**Options:**
- `--shop <shop>` (required): Your Shopify store domain
- `--products <path>`: Path to product IDs file (default: `data/product_ids.txt`)
- `--update-variants`: Switch to variant price update mode
- `--price-increase <number>`: Percentage price increase for variants (default: 10)
- `--tag <name>`: Tag to add to products in product update mode (default: `flash-sale-2025`)
- `--no-metafield`: Skip adding custom.sale_active metafield in product update mode (default: metafield is added)
- `--output <path>`: Output directory for results (default: `./benchmark-results`)
- `--max-concurrent <number>`: Max concurrent bulk operations (1-5, default: 5)
- `--bucket-count <number>`: Bucket count for speed optimization (default: 25)
- `--credentials <path>`: Custom credentials file path
- `--debug`: Enable debug logging

**Examples:**
```bash
# Basic product update benchmark (uses defaults: 5 concurrent ops, bucket count 25)
npm run benchmark -- --shop your-shop.myshopify.com

# Custom tag for product updates
npm run benchmark -- --shop your-shop.myshopify.com --tag "summer-sale-2025"

# Only add tag (skip metafield)
npm run benchmark -- --shop your-shop.myshopify.com --tag "clearance" --no-metafield

# Variant price update (10% increase, high-performance defaults)
npm run benchmark -- --shop your-shop.myshopify.com --update-variants

# Variant price update (25% increase)
npm run benchmark -- --shop your-shop.myshopify.com --update-variants --price-increase 25

# Single operation mode (slower, but works on all stores)
npm run benchmark -- --shop your-shop.myshopify.com --max-concurrent 1

# Custom concurrency settings with custom tag
npm run benchmark -- --shop your-shop.myshopify.com --max-concurrent 3 --bucket-count 5000 --tag "promo-2025"
```

**Output:**
- `benchmark-results/metrics.json` - Raw performance data
- `benchmark-results/comparison.html` - Interactive performance chart

**Test Data Safety:**
- Automatically loads benchmark tag from `data/benchmark-tag.txt`
- If tag exists: Only processes products/variants with that tag
- If no tag: Warns that it will process ALL products/variants in store

---

### 3. Delete All Products (`npm run delete-all`)

Deletes products from your store. **Automatically limited to test data when benchmark tag exists.**

**⚠️ WARNING**: This permanently deletes products. Cannot be undone!

**Basic Usage:**
```bash
npm run delete-all -- --shop your-shop.myshopify.com
```

**Options:**
- `--shop <shop>` (required): Your Shopify store domain
- `--yes`: Skip confirmation prompt
- `--max-concurrent <number>`: Number of concurrent bulk operations (1-5, default: 5)
- `--bucket-count <number>`: Bucket count for speed optimization (default: 25)
- `--credentials <path>`: Custom credentials file path
- `--canary`: Force routing to canary environment
- `--debug`: Enable debug logging

**Examples:**
```bash
# Delete test products only (with confirmation)
npm run delete-all -- --shop your-shop.myshopify.com

# Delete without waiting (auto-confirm)
npm run delete-all -- --shop your-shop.myshopify.com --yes

# Maximum performance (5 concurrent operations)
npm run delete-all -- --shop your-shop.myshopify.com --max-concurrent 5 --bucket-count 25 --yes
```

**How it works:**
- Checks for `data/benchmark-tag.txt` first
- **If tag exists**: Only deletes products with that tag (test data)
- **If no tag**: Deletes ALL products (shows warning)
- Uses Shopify's Bulk Operations API with `productDelete` mutation
- Processes deletions with up to 5 concurrent bulk operations
- Includes bucket count optimization for maximum speed
- Automatically chunks large datasets for optimal performance

**Test Data Safety:**
The script will display:
```
✓ Found benchmark tag: benchmark-1733341234567
  Will only delete products with this tag
```

Or if no tag:
```
⚠️  No benchmark tag found - will delete ALL products in store!
```

---

## Complete Testing Workflow

For a full end-to-end test of your store:

```bash
# Step 1: Generate and upload exactly 1000 test products
npm run prepare-benchmark -- --shop your-shop.myshopify.com --products 1000
# Creates unique tag (e.g., benchmark-1733341234567)
# Saves tag to data/benchmark-tag.txt

# Step 2: Run product update benchmark
npm run benchmark -- --shop your-shop.myshopify.com
# Uses tag to only benchmark test products

# Step 3: View results
open benchmark-results/comparison.html

# Step 4 (Optional): Test variant updates
npm run benchmark -- --shop your-shop.myshopify.com --update-variants --price-increase 15

# Step 5: Delete test products (preserves any existing products)
npm run delete-all -- --shop your-shop.myshopify.com --yes
# Uses tag to only delete test products
```

---

## Understanding Test Data Isolation

### Benchmark Tag System

Every `npm run prepare-benchmark` command generates a unique benchmark tag:

```
benchmark-1733341234567
         └─ Unix timestamp
```

**How it works:**

1. **Prepare**: Generates tag, tags all products, saves to `data/benchmark-tag.txt`
2. **Benchmark**: Loads tag, only processes tagged products/variants
3. **Delete**: Loads tag, only deletes tagged products

**Benefits:**
- ✅ Safe to run on stores with existing products
- ✅ Multiple test runs don't interfere with each other
- ✅ Easy cleanup - just delete tagged products
- ✅ Clear audit trail with timestamp

**Manual Override:**

To run operations on ALL products (not recommended):
```bash
# Remove tag file to disable filtering
rm data/benchmark-tag.txt

# Now commands will process ALL products (use with caution)
npm run benchmark -- --shop your-shop.myshopify.com
```

---

## Understanding the Results

### Real-Time Progress

During benchmark execution, you'll see live progress:

```
⚡ Bulk Operations Performance Benchmark

Shop:          your-shop.myshopify.com
Mode:          Product Updates (Tags + Metafields)
Updates:       Add "flash-sale-2025" tag + custom.sale_active metafield
Concurrency:   5 parallel bulk operations (default)
Bucket Count:  25 (speed optimization enabled by default)
Output:        ./benchmark-results

✓ Credentials validated
✓ Loaded 5000 products for bulk operations
Using benchmark tag: benchmark-1733341234567

🏁 Starting bulk operations benchmark...

Bulk Operations: ████████████████████████████░░ 4892/5000 (97.8%) [45s]
Sync Baseline:   ████████░░░░░░░░░░░░░░░░░░░░░░ 1234/5000 (24.7%) [45s]
```

**Note:** The "Updates:" line dynamically shows the actual tag and whether the metafield is included based on your command-line flags.

### Final Results

```
📊 Final Results

Bulk Operations:
  Products updated: 5000
  Total time:       37.5s
  Rate:             133/sec
  Errors:           0

Synchronous API (simulated baseline):
  Products updated: 5000
  Total time:       50s
  Rate:             100/sec
  Errors:           0

Winner: Bulk Operations
  33% faster than simulated sync API

Rate Limit Efficiency:
  Bulk ops cost:    ~70 points
  Sync API cost:    ~50,000 points
  Savings:          99.86%

📊 Results saved to: ./benchmark-results
  - metrics.json (raw data)
  - comparison.html (interactive performance chart)

✅ Benchmark completed successfully!
```

### Generated Output Files

#### 1. `metrics.json`
Raw performance data including:
- Timeline data (timestamp + products updated at each interval)
- Rate limit cost tracking
- Total time for each method
- Error and throttle counts

#### 2. `comparison.html`
Interactive Chart.js visualization showing:
- Products updated over time for both methods
- Real-time progress comparison
- Visual representation of throughput differences
- Performance metrics summary

---

## How It Works

### Bulk Operations API (Production Method)

**Process:**
1. Generates JSONL file with product/variant updates
2. Splits data into chunks for parallel processing
3. Uploads JSONL chunks to Shopify's staged upload API
4. Runs up to 5 concurrent `bulkOperationRunMutation` calls (default)
5. Shopify processes updates asynchronously on their infrastructure
6. Script polls every 2 seconds for operation status across all operations
7. Uses bucket count optimization (25 by default) for faster processing

**Advantages:**
- ✅ Single API call initiates thousands of updates
- ✅ Minimal rate limit consumption (~70 points for 5,000 products vs 50,000)
- ✅ Parallel processing on Shopify's infrastructure
- ✅ Ideal for batch operations and data migrations
- ✅ No throttling concerns

**Rate Limit Costs:**
- Starting operation: ~10 points
- Each status poll: ~3 points
- Data processing: NOT rate limited
- **Total for 5,000 products**: ~70 points (vs 50,000 for sync API)

### Synchronous API (Baseline for Comparison)

**Simulated at 100 products/second** to provide realistic comparison baseline.

**In production, synchronous approach would:**
- Create individual `productUpdate` or `productVariantUpdate` mutations
- Run concurrent requests in batches
- Face rate limiting (1,000 point bucket, 50 points/sec restore)
- Require throttle handling and exponential backoff
- Each product costs 10 rate limit points

**Best Used For:**
- Real-time updates (< 100 resources)
- User-initiated changes requiring immediate feedback
- Complex logic requiring per-resource validation

---

## Architecture

```
product-update/
├── scripts/                     # Command-line scripts
│   ├── prepare-benchmark.ts     # 1. Generate + upload products + extract IDs (with concurrency)
│   ├── benchmark.ts             # 2. Run performance benchmark (with concurrency)
│   └── delete-all-products.ts   # 3. Delete test products
├── lib/
│   ├── auth.ts                  # Shopify authentication & credentials
│   ├── bulk-operations/
│   │   └── index.ts             # Core bulk operations manager
│   ├── bulk-queue-manager.ts    # ⭐ Concurrent bulk operations orchestrator
│   ├── generators/
│   │   └── generate-products.ts # Product data generator (exact count support)
│   ├── runners/
│   │   ├── bulk-runner.ts       # ⭐ Product bulk operations pattern
│   │   └── variant-bulk-runner.ts # ⭐ Variant bulk operations pattern
│   └── utils/
│       ├── display.ts           # Progress bars and console formatting
│       ├── extract-product-ids.ts    # Extract product IDs (tag-aware)
│       ├── extract-variant-ids.ts    # Extract variant IDs (tag-aware)
│       ├── output.ts            # Chart generation and metrics export
│       └── product-loader.ts    # Product ID file loading
├── data/
│   ├── product_ids.txt          # Product IDs (generated by prepare)
│   └── benchmark-tag.txt        # Unique tag for test data isolation
├── benchmark-results/           # Generated after benchmark runs
│   ├── metrics.json             # Raw performance data
│   └── comparison.html          # Performance comparison chart
├── types/
│   └── index.ts                 # TypeScript type definitions
├── package.json                 # Dependencies and scripts
└── tsconfig.json                # TypeScript configuration
```

**Key Files:**

1. **`lib/bulk-queue-manager.ts`** ⭐
   - Orchestrates concurrent bulk operations (up to 5 parallel)
   - Handles workload chunking and staged uploads
   - Manages polling across multiple operations
   - Aggregates progress and provides detailed error reporting
   - Used by both prepare and benchmark scripts

2. **`lib/runners/bulk-runner.ts`** ⭐
   - Production-ready pattern for product bulk operations
   - Concurrent operation support via BulkQueueManager
   - Bucket count optimization
   - Comprehensive error handling

3. **`lib/runners/variant-bulk-runner.ts`** ⭐
   - Production-ready pattern for variant bulk operations
   - Uses `productVariantsBulkUpdate` mutation
   - Groups variants by product for efficient updates
   - Price adjustment support (percentage or fixed)

Study these files for implementing bulk operations in your own applications.

---

## Troubleshooting

### "No credentials found"
**Solution:**
- Verify: `cat credentials.json` (from the product-update directory)
- Ensure shop domain and access token are correct
- Check JSON syntax is valid
- If missing, copy from example: `cp credentials.example.json credentials.json`

### "ENOENT: no such file or directory"
**Solution:**
- Run `npm run prepare-benchmark` first to generate product IDs
- Verify products file: `ls -la data/product_ids.txt`
- Use `--products` flag to specify custom path

### Products not updating
**Solution:**
- Verify access token has `write_products` scope
- Ensure product IDs are valid GIDs for products in your store
- Run with `--debug` flag to see detailed API responses
- Check `benchmark-results/metrics.json` for errors
- Verify benchmark tag matches products in store

### "No benchmark tag found" warning
**Context:** This is normal if you haven't run `npm run prepare-benchmark` yet, or if you manually deleted `data/benchmark-tag.txt`.

**Solution:**
- If testing: Run `npm run prepare-benchmark` to generate tagged test data
- If intentional: The command will proceed with ALL products (use caution)

### TypeScript compilation errors
**Solution:**
```bash
# Type check
npm run typecheck

# Lint
npm run lint

# Rebuild
npm run build
```

### Delete command hanging or failing
**Solution:**
- Reduce concurrency: `--concurrency 20`
- Check network connection
- Verify `write_products` scope is granted
- Use `--debug` to see detailed error messages

### Benchmark shows 0 variants extracted
**Solution:**
- Ensure you ran `npm run prepare-benchmark` to create products with variants
- Check that variants were created successfully during prepare
- Run with `--debug` to see variant extraction details
- Verify the GraphQL query includes `__typename` fields

---

## Development Scripts

```bash
# Run the three core commands
npm run prepare-benchmark      # Generate and upload products (with unique tag)
npm run benchmark    # Run performance benchmark (product or variant mode)
npm run delete-all   # Delete test products (tag-aware)

# Development utilities
npm run typecheck    # Type check (no emit)
npm run lint         # Lint code
npm run build        # Build TypeScript
```

---

## Resources

- [Shopify Bulk Operations Guide](https://shopify.dev/docs/api/usage/bulk-operations)
- [GraphQL Admin API](https://shopify.dev/docs/api/admin-graphql)
- [Rate Limits Documentation](https://shopify.dev/docs/api/usage/rate-limits)
- [Product Update Mutation](https://shopify.dev/docs/api/admin-graphql/latest/mutations/productUpdate)
- [Product Variants Bulk Update](https://shopify.dev/docs/api/admin-graphql/latest/mutations/productVariantsBulkUpdate)
- [Product Delete Mutation](https://shopify.dev/docs/api/admin-graphql/latest/mutations/productDelete)
- [Bulk Operation Run Mutation](https://shopify.dev/docs/api/admin-graphql/latest/mutations/bulkOperationRunMutation)

---
