# Bulk Operations Sample App

A Shopify embedded app that benchmarks the [Admin GraphQL Bulk
Operations API](https://shopify.dev/docs/api/usage/bulk-operations/queries)
side-by-side against the synchronous equivalents, so you can see the
performance difference on your own store with your own data.

The app exposes two tests:

- **Bulk Mutation Test** — generates _N_ products and creates them via two
  paths in parallel: a fan-out of `productCreate` calls through the regular
  GraphQL API, and a single `bulkOperationRunMutation` driven by a staged
  JSONL upload. Each path's throughput, point usage, throttle behaviour,
  and timing are charted live.
- **Bulk Query Test** — exports every product (or every product within a
  past mutation test's window) via two paths: paginating through the
  `products` connection vs. running a single `bulkOperationRunQuery`. Same
  live charting and end-of-run comparison.

A test-history page persists past runs, a per-run cleanup tool removes
products created during a test, and a store-wide "delete all products"
option is available for tearing a store down between large benchmarks.

## Usage

> [!IMPORTANT]
> This app is intended for development stores. Running large mutation tests
> against a production store will create thousands of draft products.

1. Install the [Shopify CLI](https://shopify.dev/docs/api/shopify-cli#installation).
2. Clone and install dependencies:

   ```shell
   git clone https://github.com/Shopify/bulk-operations-sample-app.git
   cd bulk-operations-sample-app
   pnpm install
   ```

3. Run the app:

   ```shell
   shopify app dev
   ```

   Press **P** to open the install URL, install on a development store,
   and the app's landing page will appear.

4. Pick **Bulk Mutation Test** or **Bulk Query Test** from the landing
   page, configure the run, and click **Run Test**.

## How it works

| Path | Code |
|---|---|
| Mutation fan-out (sync) | [`runSyncBenchmark`](app/lib/benchmark.server.ts) |
| Mutation bulk operation | [`prepareBulkBenchmark` + `pollBulkBenchmarks`](app/lib/benchmark.server.ts) |
| Query pagination (sync) | [`runSyncQueryBenchmark`](app/lib/benchmark.server.ts) |
| Query bulk operation | [`prepareBulkQueryBenchmark` + `runBulkQueryBenchmark`](app/lib/benchmark.server.ts) |
| GraphQL operations | [`app/lib/graphql/mutations.ts`](app/lib/graphql/mutations.ts) |

The bulk-mutation path stages a JSONL file via `stagedUploadsCreate`,
uploads to the returned URL, then hands the upload path to
`bulkOperationRunMutation` for Shopify to replay row-by-row server-side.
The bulk-query path sends the GraphQL operation as a string to
`bulkOperationRunQuery` and downloads the resulting JSONL when the
operation completes.

The sync paths use a small rate controller that watches
`extensions.cost.throttleStatus` on every response and adapts concurrency
to track the full point budget rather than a fixed requests-per-second
cap.

## Built with

- [React Router v7](https://reactrouter.com/) (embedded admin app)
- [Polaris web components](https://shopify.dev/docs/api/app-home/polaris-web-components)
- [`@shopify/shopify-app-react-router`](https://shopify.dev/docs/api/shopify-app-react-router)
- [Prisma](https://www.prisma.io/) + SQLite (session + test-history storage)

## Feedback and issues

Issues and feature requests on this repo are disabled. Please post
questions, bug reports, and feedback as a new topic in the
[`#graphql-troubleshooting` category of the Shopify Dev Community][community],
prefixed with `[Bulk Operations Sample App]`. See
[CONTRIBUTING.md](CONTRIBUTING.md).

[community]: https://community.shopify.dev/new-topic?category=graphql-troubleshooting&title=%5BBulk%20Operations%20Sample%20App%5D%20

## License

[MIT](LICENSE)
