# ✅ Runtime Authentication Fix Complete

## Problem
The CLI was failing at runtime with:
```
ShopifyError: Cannot initialize Shopify API Library. Missing values for: adminApiAccessToken
```

## Root Cause
The `@shopify/shopify-api` library was configured with `isCustomStoreApp: true`, which requires `adminApiAccessToken` at initialization time. However, our CLI tool needs to work with **multiple shops dynamically**, each with their own access tokens loaded from a credentials file.

## Solution

### 1. Removed `isCustomStoreApp` flag
Changed `src/lib/auth.ts` to not use the `isCustomStoreApp` configuration since we manage per-shop tokens dynamically:

```typescript
// Before
this.shopifyApi = shopifyApi({
  // ... other config
  isCustomStoreApp: true, // ❌ Requires adminApiAccessToken
  adminApiAccessToken: ???, // We don't have a single token
});

// After
this.shopifyApi = shopifyApi({
  // ... other config
  // Note: We do NOT set isCustomStoreApp or adminApiAccessToken
  // because we manage per-shop tokens dynamically via customAppSession()
});
```

### 2. Use `customAppSession()` for per-shop sessions
The library provides `customAppSession()` specifically for this use case:

```typescript
const session = this.shopifyApi.session.customAppSession(shop);
session.accessToken = credentials.accessToken;
```

### 3. Fixed credential store default
Changed the CLI to default to `FileCredentialStore` instead of `EnvCredentialStore`:

```typescript
// Before: defaulted to env vars
const credentialStore = credentials
  ? new FileCredentialStore(credentials)
  : new EnvCredentialStore();

// After: defaults to file-based credentials
const credentialStore = new FileCredentialStore(credentials);
```

### 4. Fixed credential lookup
Updated `FileCredentialStore.getCredentials()` to search by both:
- Direct key lookup (for aliases like "source-shop")
- `shop` property value (for actual shop domains)

```typescript
// First try direct key lookup
const direct = this.credentialsCache?.get(shop);
if (direct) return direct;

// If not found, search by shop property value
for (const [, credentials] of this.credentialsCache.entries()) {
  if (credentials.shop === shop) {
    return credentials;
  }
}
```

### 5. Fixed null `field` handling in userErrors
Shopify's GraphQL API can return `userErrors` with `field: null`:

```typescript
// Before
userErrors.map((e) => `${e.field.join(".")}: ${e.message}`)
// ❌ Crashes when e.field is null

// After
userErrors.map((e) => {
  const fieldPath = e.field ? e.field.join(".") : "general";
  return `${fieldPath}: ${e.message}`;
})
// ✅ Safely handles null fields
```

## Verification

### ✅ Build succeeds
```bash
$ npm run build
> tsc
```

### ✅ Authentication works
```bash
$ npm start -- --from bulk-operations-perf-metrics.myshopify.com \
               --to bulk-ops-regular.myshopify.com \
               --for products --dry-run

✔ Credentials validated for both source and destination shops
```

### ✅ API calls work
The CLI now successfully:
1. Loads credentials from `~/.shopify-store-copy/credentials.json`
2. Creates GraphQL clients for both shops
3. Validates credentials with actual API calls
4. Initiates bulk operations (fails with expected error if one is already running)

## Current Status

**Authentication: FULLY WORKING** ✅

The only remaining error is a legitimate Shopify API constraint:
```
Error: A bulk query operation for this app and shop is already in progress:
gid://shopify/BulkOperation/6635258839336
```

This is expected behavior - Shopify allows only one bulk operation per app per shop at a time. The solution is to:
1. Wait for existing operation to complete, or
2. Cancel the existing operation, or
3. Use a different test shop

## Next Steps

1. **Test with clean shop** - Use a shop without running bulk operations
2. **Implement other resources** - customers, orders, discounts, content
3. **Add bulk operation cancellation** - Helper to cancel existing operations
4. **Production testing** - Test full export → transform → import workflow
