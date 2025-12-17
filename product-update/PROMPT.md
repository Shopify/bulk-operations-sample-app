# Prompt: Build Bulk Operations Product Update System

Build a production-ready CLI tool that uses Shopify's Bulk Operations API to update thousands of products at scale. The tool should update products with flash sale data (tags and metafields) using concurrent bulk operations for maximum throughput.

## What Already Exists

**App Setup Files:**
- `package.json` with dependencies installed
- `tsconfig.json` configured for strict TypeScript with ESM modules
- `.gitignore` and `credentials.example.json`

**Required External Setup:**
- Credentials file at `~/.product-update/credentials.json` with shop credentials (shop domain, access token, API version)
- Product IDs file at `data/product_ids.txt` with one product GID per line

**Dependencies:**
- Use `@shopify/shopify-api@^12.1.2` for Shopify GraphQL Admin API client
- Configure API version as `2026-01` (January 2026) - required for concurrent bulk operations and performance improvements
- You may use other standard npm packages for CLI functionality (argument parsing, terminal styling, progress indicators, etc.)
- Avoid adding additional Shopify-specific dependencies beyond `@shopify/shopify-api`

## What You Need to Build

### Core System Overview

Create a CLI tool that:
1. **Authenticates** with Shopify Admin API using credentials file
2. **Loads product IDs** from a file (streaming, not buffering)
3. **Updates products** via Bulk Operations API with tags and metafields
4. **Supports concurrent operations** (1-5 parallel bulk operations)
5. **Tracks progress** with live updates and callbacks
6. **Handles errors** gracefully with detailed messages

### Updates Applied

Each product updated with:
- **Tag**: `"flash-sale-2025"`
- **Metafield**: `custom.sale_active = "true"` (type: `single_line_text_field`)

## Architecture

**Required files:**
- `main.ts` - Main CLI entrypoint
- `lib/auth.ts` - Authentication & credential management
- `lib/bulk-operations.ts` - Core bulk operations lifecycle
- `lib/bulk-queue-manager.ts` - Concurrent operation queue
- `lib/export-cache.ts` - Cache bulk query results
- `lib/runners/bulk-runner.ts` - Production pattern for product updates
- `lib/utils/product-loader.ts` - Load product IDs from file

---

## Performance Optimization

1. **Concurrent Operations**: Up to 5 parallel bulk operations per shop
2. **Bucket Count Header**: `X-Bulk-Mutation-Bucket-Count: <number>` - tells Shopify to allocate more processing resources (typical values: 25 (default), 100, 1000)
3. **Intelligent Chunking**:
   - Small datasets: split into `maxConcurrent` chunks
   - Large datasets: split by ~100MB file size limit

**Key Design:**
- Non-blocking: start all operations immediately, poll separately
- Separate enqueueing and polling loops (avoids deadlock)

## Implementation Requirements

### 1. Authentication System (`lib/auth.ts`)

**Requirements:**
- Read credentials from `~/.product-update/credentials.json`
- Support multiple shop credentials in one file
- Create authenticated GraphQL clients using `@shopify/shopify-api@^12.1.2`
- Initialize Shopify API with API version `2026-01` (use `ApiVersion.January26` constant)
- Validate credentials before operations
- Support debug logging option
- Handle missing/invalid credentials gracefully

**Credential Format:**
```json
{
  "shop-name.myshopify.com": {
    "shop": "shop-name.myshopify.com",
    "accessToken": "shpat_...",
    "apiVersion": "2026-01"
  }
}
```

### 2. Bulk Operations Manager (`lib/bulk-operations.ts`)

**Purpose**: Complete bulk operations lifecycle for queries and mutations.

**Critical Operations:**
1. Create staged upload URL for JSONL files
2. Upload JSONL data to staged URL using HTTP POST with form data
3. Run bulk mutation with staged file path and optional bucket count header
4. Poll operation status until completion
5. Handle all operation states (created, running, completed, failed, etc.)

**Requirements:**
- Use async generators for JSONL streaming
- Poll every 2 seconds for status updates
- Calculate and emit progress (timestamp, completion percentage, products processed)
- Support custom GraphQL mutations
- Include proper headers (access token, routing)
- Handle malformed responses

**Bucket Count Implementation:**
The bucket count is a performance optimization that controls how Shopify processes your bulk operation:
- Add header `X-Bulk-Mutation-Bucket-Count: <number>` when starting bulk mutations
- This header tells Shopify to allocate more processing resources to your operation
- Higher values (e.g., 100, 1000) = faster processing
- Only applies to bulk mutations, not queries
- Pass as extra header parameter when calling the bulk mutation GraphQL endpoint
- Example: When calling `bulkOperationRunMutation`, include the header in the mutation request

**Bucket Count & JSONL Format:**
- Add header `X-Bulk-Mutation-Bucket-Count: <value>` when calling `bulkOperationRunMutation`
- JSONL format: `{"input":{"id":"gid://shopify/Product/123","tags":["flash-sale-2025"],"metafields":[{"namespace":"custom","key":"sale_active","value":"true","type":"single_line_text_field"}]}}`

**CRITICAL: Staged Upload Path Extraction**

When creating a staged upload using `stagedUploadsCreate`, the response contains:
```typescript
{
  url: "https://shopify-staged-uploads.storage.googleapis.com/",
  resourceUrl: "https://shopify-staged-uploads.storage.googleapis.com/",
  parameters: [
    { name: "key", value: "tmp/74160341170/bulk/bc2af124-.../bulk-op-data.jsonl" },
    { name: "Content-Type", value: "text/jsonl" },
    // ... other parameters
  ]
}
```

**CORRECT IMPLEMENTATION**: Extract the `key` parameter value from the `parameters` array and use THAT as the `stagedUploadPath`:

```typescript
const keyParam = stagedTarget.parameters.find(p => p.name === 'key');
const stagedUploadPath = keyParam.value;  // e.g., "tmp/74160341170/bulk/uuid/file.jsonl"
```

**CRITICAL: Operation Polling Strategy**

**CORRECT IMPLEMENTATION**: Poll the specific operation by its ID using the `node` query:

```typescript
const operation = await graphqlClient.query(`
  query {
    node(id: "${operationId}") {
      ... on BulkOperation {
        id
        status
        objectCount
        errorCode
        url
      }
    }
  }
`);
```

**Implementation pattern**:
1. `bulkOperationRunMutation` returns an operation ID - **store this ID**
2. Pass the operation ID to your polling function
3. Poll using `node(id: ...)` query with the specific operation ID
4. This ensures you're tracking YOUR operation, not an old one

### 3. Concurrent Operations Queue (`lib/bulk-queue-manager.ts`)

**Purpose**: Manage multiple concurrent bulk operations efficiently.

**Key Features:**
- Support 1-5 concurrent operations (Shopify's max limit)
- Intelligent workload chunking based on size and concurrency
- Queue additional operations when slots are full
- Track state of each operation (queued, running, completed, failed)
- Aggregate progress across all operations
- Handle individual operation failures without stopping others
- Support optional bucket count parameter for speed optimization

**Chunking Strategy:**
The queue manager must intelligently split the workload into chunks:

1. **Small Datasets (< 100MB total):**
   - Split into `maxConcurrent` chunks (up to 5) for maximum parallelism
   - Example: 1000 products with 5 concurrent → 200 products per chunk
   - This maximizes throughput by using all available concurrent slots

2. **Large Datasets (> 100MB total):**
   - Split by file size limit (~100MB per chunk)
   - Calculate: `totalChunks = ceil(totalSize / maxFileSizeBytes)`
   - Distribute lines evenly across chunks

3. **Chunk Distribution:**
   - Calculate lines per chunk: `linesPerChunk = ceil(totalLines / targetChunks)`
   - Use array slicing to create equal-sized chunks
   - Each chunk contains a subset of JSONL lines

**Concurrency Control Implementation:**
The queue manager must prevent exceeding Shopify's concurrent operation limit:

1. **Slot Management:**
   - Track currently running operations (status = "running")
   - Before starting new operation, check: `runningCount < maxConcurrent`
   - If slots full, wait with polling interval (e.g., 2 seconds)
   - Use async/await with `while` loop for slot checking

2. **Enqueue Process:**
   - Wait for free slot
   - Upload JSONL to staged URL
   - Start bulk mutation (returns operation ID immediately)
   - Track operation in map with status "running"
   - Don't wait for completion - move to next chunk

3. **Parallel Polling Strategy:**
   - Start a background polling task that runs independently
   - While enqueueing chunks OR running operations exist:
     - Check status of all tracked operations
     - Update object counts and statuses
     - Mark completed/failed operations
   - This prevents deadlock (enqueueing waits for slots, polling frees slots)

**Progress Tracking:**
- Aggregate `objectCount` from all operations
- Call progress callback with total across all chunks
- Update happens during polling, not enqueueing
- Format: `{ totalCompleted: number }`

**Requirements:**
- Use Map to track operations by ID
- Use Promise-based concurrency control with async/await
- Implement separate enqueueing and polling loops to avoid deadlock
- Emit combined progress from all running operations
- Calculate total products processed across operations
- Respect concurrency limits strictly
- Clean up completed operations after all finish

**Technical Flow:**
```
1. Split workload into chunks (chunking strategy above)
2. Start background polling task (runs continuously)
3. For each chunk:
   a. Wait for free slot
   b. Upload JSONL
   c. Start bulk mutation (non-blocking)
   d. Track in operations map
4. Set enqueuingComplete flag
5. Wait for polling task to finish (all operations completed)
6. Return results
```

---

### 4. Export Cache System (`lib/export-cache.ts`)

**Purpose**: Cache and parse bulk operation query results.

**Key Features:**
- Download JSONL results from bulk query operations
- Cache results locally to avoid re-downloading
- Stream parse JSONL (readline, not buffering)
- Extract data from nested GraphQL response structures

**Requirements:**
- Use `fs.createReadStream` + `readline` for memory efficiency
- Handle malformed JSONL lines gracefully
- Support different resource types (products, variants, etc.)
- Cache by operation ID or URL
- Provide streaming access to cached data

---

### 5. Production Bulk Runner (`lib/runners/bulk-runner.ts`)

**Purpose**: Production-ready pattern for bulk product updates with concurrency. This is the high-level orchestrator that ties together the bulk operations manager and queue manager.

**Key Features:**
- Update products with tags and metafields
- Support concurrent operations (1-5 parallel)
- Split products across operations for optimal performance
- Support bucket count optimization
- Comprehensive progress tracking
- Heavily documented (reference implementation)

**Implementation Flow:**

1. **JSONL Generation:**
   - Take array of product IDs and update configuration
   - For each product ID, create JSONL line with mutation input (see format in Bulk Operations section)
   - Store all lines in memory (acceptable for product count, not product data)

2. **Queue Manager Initialization:**
   - Create `BulkQueueManager` instance with config:
     - `shop`: shop domain
     - `maxConcurrent`: user-specified (1-5)
     - `maxFileSizeBytes`: ~100MB target
     - `pollIntervalMs`: 2000 (2 seconds)
     - `bucketCount`: optional optimization value
   - Pass bulk operations manager instance to queue

3. **Chunking:**
   - Call queue manager's `chunkWorkload(jsonlLines)` method
   - Returns array of chunks with index, lines, and estimated size

4. **Processing:**
   - Call queue manager's `processChunks(chunks, mutation, progressCallback)`
   - Queue manager handles concurrency, enqueueing, and polling
   - Progress callback receives aggregated count from all operations

5. **Result Aggregation:**
   - Queue manager returns array of operation results
   - Check each operation status (completed vs failed)
   - Sum total products updated across all chunks
   - Calculate total time (end - start)
   - Return consolidated result

**Product Update Mutation:**
Use this GraphQL mutation string:
```graphql
mutation productUpdate($input: ProductInput!) {
  productUpdate(input: $input) {
    product {
      id
      title
      tags
    }
    userErrors {
      field
      message
    }
  }
}
```

**Requirements:**
- Generate JSONL using standard loops (not streaming here - already in memory)
- Use queue manager for all chunking and concurrency logic
- Don't reimplement chunking or polling - delegate to queue manager
- Aggregate progress from all operations via callback
- Return detailed results (success/failure, products updated, time taken, chunks processed)
- Handle partial failures (some operations succeed, others fail)
- Support progress callbacks with timestamp and count

---

### 6. Product Loader Utility (`lib/utils/product-loader.ts`)

**Purpose**: Load product IDs from file efficiently.

**Requirements:**
- Use `fs.createReadStream` + `readline` for streaming
- Read one product GID per line
- Skip empty lines and comments
- Validate GID format
- Return array of product IDs
- Handle file not found errors

---

### 7. Main CLI Script (`main.ts`)

**Purpose**: CLI entrypoint that orchestrates bulk operations on products.

**CLI Arguments:**
- `--shop <shop>` (required): Shop domain
- `--products <path>`: Product IDs file (default: `data/product_ids.txt`)
- `--output <path>`: Output directory (default: `./benchmark-results`)
- `--credentials <path>`: Custom credentials file path
- `--max-concurrent <number>`: Max concurrent operations (1-5, default: 1)
- `--bucket-count <number>`: Bucket count for speed optimization
- `--canary`: Force canary environment routing
- `--debug`: Enable debug logging

**Flow:**
1. Parse CLI arguments and validate required options
2. Load and validate credentials
3. Load product IDs from file
4. Initialize bulk operations manager and runner
5. Display configuration (shop, product count, concurrency)
6. Start bulk operations with progress tracking
7. Display live progress with spinner
8. Handle completion or errors
9. Display final results (products updated, time taken, rate)

**Progress Display:**
- Show products updated, elapsed time, rate per second
- Update progress smoothly (avoid flickering)
- Use colored/formatted terminal output for clarity
- Consider using progress spinners or bars for better UX

---

## Technical Requirements

### Memory Efficiency
- **Never buffer entire datasets in memory**
- Use async generators for JSONL generation
- Use `fs.createReadStream` + `readline` for file reading
- Stream uploads using `fetch`

### TypeScript Standards
- Strict mode enabled
- ESM modules
- Target ES2022
- Explicit return types on all functions
- No unchecked indexed access
- Never use `any` - use `unknown` with type guards

### Error Handling
- Try/catch around all async operations
- Detailed error messages with context
- Graceful degradation on failures
- Proper exit codes (0 for success, 1 for failures)

### Code Quality
- JSDoc comments on public functions
- Type-safe interfaces for all data structures
- Discriminated unions for operation states
- Readonly types for configuration
- Follow Node.js best practices

---

## Shopify Bulk Operations Flow

### High-Level Process

**For Mutations:**
1. Create staged upload (get URL for JSONL upload)
2. Upload JSONL data to staged URL
3. Run bulk mutation with staged file path
4. Poll operation status until completed
5. Handle success or failure

**For Queries:**
1. Run bulk query with GraphQL query
2. Poll operation status until completed
3. Download JSONL results from result URL
4. Parse and process results

### Key GraphQL Operations

**Staged Upload Creation:**
- Get temporary upload URL for JSONL file
- Specify resource type, filename, mime type, HTTP method
- Returns upload URL and parameters

**Bulk Mutation Execution:**
- Provide mutation string and staged upload path
- Returns operation ID and initial status
- Operation runs asynchronously

**Operation Status Polling:**
- Query current bulk operation status
- Check status field (CREATED, RUNNING, COMPLETED, FAILED, etc.)
- Get object count, file size, result URL when completed
- Check for error codes on failure

### Operation States
Handle these states: CREATED, RUNNING, COMPLETED, FAILED, CANCELED, EXPIRED, CANCELING

### JSONL Format Rules
- One JSON object per line (no arrays)
- Each line is one mutation input
- No trailing commas
- Each line must be valid JSON
- File must be valid UTF-8

---

## Success Criteria

**Core Functionality:**
- ✅ Successfully authenticate with Shopify Admin API
- ✅ Load product IDs from file efficiently
- ✅ Update all products with tags and metafields
- ✅ Support concurrent operations (1-5)
- ✅ Display live progress during execution
- ✅ Complete without errors on valid data

**Performance:**
- ✅ Handle large datasets (10,000+ products)
- ✅ Memory usage remains stable (streaming, no buffering)
- ✅ Concurrent operations significantly faster than single operation
- ✅ Bucket count optimization improves speed

**Reliability:**
- ✅ Handle network errors gracefully
- ✅ Recover from individual operation failures
- ✅ Validate inputs before execution
- ✅ Provide clear error messages

**Code Quality:**
- ✅ TypeScript compiles without errors
- ✅ All functions properly typed
- ✅ Code follows streaming patterns
- ✅ Well-documented and readable

---

## Implementation Guidance

### Use Shopify MCP Tools
- Validate GraphQL queries and mutations
- Look up exact field names and types in schema
- Verify bulk operations support for resource types
- Check API documentation for specifications

### Key Constraints
- Operations run asynchronously (must poll for completion)
- Only one bulk operation allowed at a time (without canary)
- JSONL files must be uploaded to Shopify's staged upload
- Files are temporary (download results promptly)
- Operations can take minutes to complete

### Development Approach
1. Ensure `@shopify/shopify-api@^12.1.2` is installed (v12+ is required for API version compatibility)
2. Start with authentication and credential loading
3. Build core bulk operations manager (upload, execute, poll)
4. Add concurrent queue manager
5. Create production runner that uses both
6. Build main CLI script that ties everything together
7. Test with small datasets first, then scale up

### Testing
- Run type check: `npm run typecheck`
- Test with small product counts first
- Verify products are updated correctly in Shopify Admin
- Test concurrent operations with `--max-concurrent` flag
- Validate error handling with invalid data

---

## Expected Usage

```bash
# Basic usage
tsx main.ts --shop your-shop.myshopify.com

# With concurrent operations and optimization
tsx main.ts \
  --shop your-shop.myshopify.com \
  --max-concurrent 5 \
  --bucket-count 1000 \
  --canary

# With custom product file and credentials
tsx main.ts \
  --shop your-shop.myshopify.com \
  --products custom-products.txt \
  --credentials ~/.custom-credentials.json
```

Expected output: Live progress display with products updated count, elapsed time, throughput rate, and completion status.
