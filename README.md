# Shopify Store Copy Tool

A TypeScript CLI tool for copying data between Shopify shops using bulk operations. Built with type safety, streaming architecture, and proper dependency resolution.

## Features

- ✅ **Bulk Operations**: Uses Shopify's bulkOperationRunQuery and bulkOperationRunMutation for efficient large-dataset handling
- ✅ **Streaming Architecture**: Memory-efficient JSONL processing with async iterables
- ✅ **ID Translation**: Automatic source → destination ID mapping with referential integrity
- ✅ **Schema-Driven**: Introspects GraphQL schema for field mapping and dependency resolution
- ✅ **Type-Safe**: Full TypeScript with strict mode and discriminated unions
- ✅ **Progress Tracking**: Real-time progress indicators with ora spinners
- ✅ **Validated GraphQL**: All queries validated against Shopify Admin API schema

## Supported Resources

- **Products** ✅ (with variants, images, metafields, collections)
- **Customers** 🚧 (planned)
- **Orders** 🚧 (read-only, reference)
- **Discounts** 🚧 (planned)
- **Content** 🚧 (pages, blogs, metaobjects)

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

# Dry run (validate without executing)
./dist/index.js --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products --dry-run

# Copy multiple resource types
./dist/index.js --from source-shop.myshopify.com --to dest-shop.myshopify.com --for products,customers
```

### Using npm scripts

```bash
# Development mode (with tsx)
npm run dev -- --from shop-a --to shop-b --for products

# Production mode
npm start -- --from shop-a --to shop-b --for products
```

## Architecture

### Core Modules

```
src/
├── types/           # TypeScript type definitions with discriminated unions
├── lib/             # Core functionality
│   ├── auth.ts      # Multi-shop authentication with SessionStorage
│   ├── bulk-operations.ts  # Bulk query/mutation orchestration
│   ├── schema-introspector.ts  # Dependency graph & field analysis
│   ├── id-mapper.ts         # Source → destination ID translation
│   └── transformer.ts       # Query → mutation transformation pipeline
├── resources/       # Resource-specific handlers
│   └── products.ts  # Products export/transform/import workflow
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

### ID Mapping

Source shop global IDs (GIDs) are shop-specific and must be rewritten:

```typescript
// Source: gid://shopify/Product/123 (source shop)
// After import: gid://shopify/Product/456 (dest shop)
// Mapper tracks: 123 → 456 for future references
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
- ✅ Complete products copy workflow
- ✅ Validated GraphQL operations
- ✅ Type-safe implementation
- ✅ Memory-efficient streaming
- ✅ Comprehensive error handling

Remaining work:
- Customers, orders, discounts, content handlers
- Integration tests with real shops
- Incremental/differential copy mode
- Resume from failure capability

## References

- [Shopify Bulk Operations Guide](https://shopify.dev/docs/api/usage/bulk-operations/queries)
- [Bulk Import Documentation](https://shopify.dev/docs/api/usage/bulk-operations/imports)
- [Admin GraphQL API Reference](https://shopify.dev/docs/api/admin-graphql)

## License

MIT
