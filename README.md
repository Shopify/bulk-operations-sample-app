# Shopify Bulk Operations Tools

A TypeScript toolkit for Shopify bulk operations, featuring:
1. **Store Copy Tool** - Copy data between Shopify shops
2. **Performance Benchmark** - Compare Bulk Operations vs Synchronous API

Built with type safety, streaming architecture, and proper dependency resolution.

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

## Supported Resources

- **Products** ✅ (with variants, images, metafields, collections)
- **Customers** ✅ (with contact info, tags, and metadata)
- **Orders** 🚧 (read-only, reference)
- **Discounts** 🚧 (planned)
- **Content** 🚧 (pages, blogs, metaobjects)

## Quick Links

- **[Store Copy Tool Usage](#usage)** - Copy data between shops
- **[Performance Benchmark](./BENCHMARK.md)** - Compare API methods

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

Create `~/.shopify-store-copy/credentials.json`:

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

## Usage

### Basic Usage

```bash
# Copy products from one shop to another
./dist/index.js --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products

# Copy customers
./dist/index.js --from source-shop.myshopify.com --to dest-shop.myshopify.com --for customers

# Dry run (validate without executing)
./dist/index.js --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products --dry-run

# Copy multiple resource types
./dist/index.js --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products,customers
```

### Advanced Features

```bash
# Resume from cached export (skip re-export, saves hours)
./dist/index.js --from shop-a --to shop-b --for products --resume

# Force fresh export (ignore cache)
./dist/index.js --from shop-a --to shop-b --for products --force-export

# Cancel any running bulk operations first
./dist/index.js --from shop-a --to shop-b --for products --cancel-previous-export

# Enable debug logging for troubleshooting
./dist/index.js --from shop-a --to shop-b --for products --debug

# List all cached exports
./dist/index.js list-exports
./dist/index.js list-exports --shop source-shop.myshopify.com
```

### Using npm scripts

```bash
# Development mode (with tsx)
npm run dev -- --from shop-a --to shop-b --for products

# Production mode
npm start -- --from shop-a --to shop-b --for products --resume
```

## Architecture

### Core Modules

```
src/
├── types/           # TypeScript type definitions with discriminated unions
├── lib/             # Core functionality
│   ├── auth.ts                  # Multi-shop authentication with SessionStorage
│   ├── bulk-operations.ts       # Bulk query/mutation orchestration + caching
│   ├── export-cache.ts          # Export result caching with validation
│   ├── schema-introspector.ts   # Dependency graph & field analysis
│   ├── id-mapper.ts             # Source → destination ID translation (per shop pair)
│   └── transformer.ts           # Query → mutation transformation pipeline
├── resources/       # Resource-specific handlers
│   ├── products.ts  # Products export/transform/import workflow
│   └── customers.ts # Customers export/transform/import workflow
└── index.ts        # CLI entry point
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
~/.shopify-store-copy/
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
~/.shopify-store-copy/mappings/shop-a-to-shop-b/id-mappings.json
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

- Maximum JSONL file size: 20MB (Shopify limit)
- Bulk operations timeout: 24 hours for mutations, 10 days for queries
- One bulk operation of each type (query/mutation) per shop at a time
- Orders are read-only (cannot be bulk imported)

## Troubleshooting

### "No credentials found for shop"

Ensure credentials are configured in `~/.shopify-store-copy/credentials.json` or environment variables.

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

This is a production-ready foundation with:
- ✅ Complete products copy workflow (variants, images, metafields, collections)
- ✅ Complete customers copy workflow (contact info, tags, metadata)
- ✅ Export caching with validation-gated resume (hours → seconds)
- ✅ ID mapping persisted per shop pair
- ✅ Bulk operation cancellation
- ✅ Debug mode for troubleshooting
- ✅ Validated GraphQL operations
- ✅ Type-safe implementation
- ✅ Memory-efficient streaming
- ✅ Comprehensive error handling

Remaining work:
- Orders, discounts, content resource handlers
- Integration tests with real shops
- Incremental/differential copy mode (skip existing resources)
- Webhook-based operation monitoring (vs polling)

## References

- [Shopify Bulk Operations Guide](https://shopify.dev/docs/api/usage/bulk-operations/queries)
- [Bulk Import Documentation](https://shopify.dev/docs/api/usage/bulk-operations/imports)
- [Admin GraphQL API Reference](https://shopify.dev/docs/api/admin-graphql)

## License

MIT
