# Quick Start Guide

## Prerequisites

- Node.js 20+ installed
- Access to two Shopify shops (source and destination)
- Admin API access tokens for both shops with required scopes

## Step 1: Install Dependencies

```bash
npm install
```

## Step 2: Configure Credentials

### Option A: Environment Variables

```bash
export SOURCE_SHOP_TOKEN="shpat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
export DEST_SHOP_TOKEN="shpat_yyyyyyyyyyyyyyyyyyyyyyyyyyyyy"
```

### Option B: Credentials File

```bash
mkdir -p ~/.shopify-bulk-operations
cp credentials.example.json ~/.shopify-bulk-operations/credentials.json
```

Edit the file with your actual shop domains and tokens.

## Step 3: Build the Project

```bash
npm run build
```

## Step 4: Run Your First Copy

### Dry Run (Recommended First)

```bash
npm start -- \
  --from source-shop.myshopify.com \
  --to dest-shop.myshopify.com \
  --for products \
  --dry-run
```

This will:
- ✅ Validate credentials
- ✅ Export products from source
- ✅ Count how many would be copied
- ❌ NOT import anything (safe)

### Actual Copy

```bash
npm start -- \
  --from source-shop.myshopify.com \
  --to dest-shop.myshopify.com \
  --for products
```

This will:
1. Export products from source shop
2. Transform data (flatten GraphQL, rewrite IDs, strip read-only fields)
3. Import products to destination shop
4. Save ID mappings to `id-mappings-{timestamp}.json`
5. Print copy statistics

## Expected Output

```
🏪 Shopify Store Copy Tool

Source:      source-shop.myshopify.com
Destination: dest-shop.myshopify.com
Resources:   products
Dry Run:     No

✔ Credentials validated for both source and destination shops
Source scopes:      read_products, write_products, read_inventory
Destination scopes: read_products, write_products

Resource order (by dependencies): products

📦 Processing: products

Exporting products from source shop...
Export progress: 57 objects processed
Products exported successfully

Transforming product data...
Transformed 25 products

Importing products to destination shop...
Import progress: 25 operations processed
Imported 25 products successfully

Product copy completed successfully!
Total products mapped: 25

ID mappings saved to: id-mappings-1234567890.json

📊 Copy Statistics:
Total resources copied: 25
  Product: 25

✅ Store copy completed!
```

## What Gets Copied

### Products
- Title, description, handle
- Product type, vendor, tags, status
- SEO metadata
- Variants (SKU, price, compare-at-price, barcode, inventory policy)
- Images (URLs, alt text)
- Metafields (namespace, key, value, type)
- Collection associations (IDs only, collections must exist in destination)

### Customers
- First name, last name, email
- Phone, note, tags
- Locale, tax exempt status

### Orders (Read-Only Export)
- Order name, email, status
- Price data (subtotal, total, shipping, tax)
- Customer references
- Line items with product/variant references
- Shipping and billing addresses
- **Note:** Orders are exported for **dependency tracking only**. They cannot be bulk imported (created via checkout/API only)

### NOT Copied (Yet)
- Inventory levels (inventory API, not bulk mutation)
- Product media (videos, 3D models)
- Selling plans
- Bundle components
- Discounts
- Content (pages, blogs)

## Troubleshooting

### "No credentials found for shop"

**Problem**: Credentials not configured correctly

**Solution**:
```bash
# Check file location
cat ~/.shopify-store-copy/credentials.json

# Or use environment variables
export SOURCE_SHOP_TOKEN="shpat_..."
export DEST_SHOP_TOKEN="shpat_..."
```

### "GraphQL validation errors"

**Problem**: Query uses fields not in current API version

**Solution**: The queries have been validated against the latest schema. If you see this, you may be using an older API version. Update your Shopify app to use API version 2024-10 or later.

### "Bulk operation failed with status: FAILED"

**Problem**: Operation timed out or encountered errors

**Solution**:
1. Check `partialDataUrl` in error output for incomplete results
2. Reduce dataset size (filter products by date, type, etc.)
3. Ensure all required API scopes are granted

### "Failed to upload to staged URL"

**Problem**: Network issue or file too large

**Solution**:
1. Check JSONL file is under 20MB limit
2. Verify network connectivity
3. Retry the operation

## Advanced Usage

### Copy Multiple Resource Types

```bash
npm start -- \
  --from source-shop.myshopify.com \
  --to dest-shop.myshopify.com \
  --for products,customers,orders
```

**Implemented resources:**
- `products` - Full export/import with variants, images, metafields
- `customers` - Full export/import with basic customer data
- `orders` - Export-only (read-only) for dependency tracking

**Note:** Orders are read-only in Shopify and cannot be bulk imported. They're exported for reference tracking and to identify product/customer dependencies.

### Custom Credentials File

```bash
npm start -- \
  --from source-shop.myshopify.com \
  --to dest-shop.myshopify.com \
  --for products \
  --credentials /path/to/credentials.json
```

## Required API Scopes

Your Shopify app/access token must have:

- `read_products` - Export products from source shop
- `write_products` - Import products to destination shop
- `read_inventory` - Export inventory data (variants)

Optional (for full functionality):
- `read_customers`, `write_customers` - Customer copy
- `read_orders` - Order reference tracking
- `read_discounts`, `write_discounts` - Discount copy

## ID Mapping Reference

After a successful copy, you'll have a file like `id-mappings-1234567890.json`:

```json
[
  {
    "sourceId": "gid://shopify/Product/123",
    "destinationId": "gid://shopify/Product/456",
    "resourceType": "Product"
  },
  ...
]
```

This is useful for:
- Auditing what was copied
- Resuming failed operations
- Building external integrations that need ID translation

## Next Steps

1. **Verify the copy**: Check destination shop admin to ensure products look correct
2. **Test checkout**: Place test orders to verify inventory, pricing
3. **Expand to other resources**: Once products work, add customers, orders, etc.
4. **Automate**: Set up scheduled jobs for incremental syncs

## Support

- Check `IMPLEMENTATION_SUMMARY.md` for architecture overview
- See `DEPENDENCY_RESOLUTION_ARCHITECTURE.md` for deep dive on export-first pattern
- Review `README.md` for full documentation
- Check `progress.md` for implementation status
- File issues at https://github.com/your-repo/issues (if public)

## Important Notes

⚠️ **This copies data, it doesn't migrate settings**. Things like payment gateways, shipping rates, taxes, etc. must be configured manually in the destination shop.

⚠️ **Test with development shops first**. Don't run this against production until you've verified it works with your data structure.

⚠️ **Bulk operations are async**. Large datasets take time. Be patient and watch the progress indicators.
