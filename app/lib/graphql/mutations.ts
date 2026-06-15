/**
 * GraphQL mutations and queries for the benchmark app.
 *
 * Two forms of productCreate exist:
 * - PRODUCT_CREATE: tagged template for admin.graphql() in the sync path
 * - PRODUCT_CREATE_BULK_MUTATION: plain string for bulkOperationRunMutation's mutation param
 */

/**
 * Sync path: paginate through every product with the full field selection.
 * Mirrors the mutation input shape so we're measuring an apples-to-apples
 * "export every product we just created" workload: title, descriptionHtml,
 * SEO, tags, options, metafields, and every variant with its pricing data.
 *
 * Note: these are written as flat, pre-indented template strings (no
 * interpolation of nested fragments) so the code blocks we display in the
 * benchmark-form preview render cleanly. Previously we had a shared
 * `PRODUCT_QUERY_FIELDS` constant interpolated via `${...}`, but that mixed
 * indentation levels and made the rendered block look jagged.
 */
export const PRODUCTS_PAGINATED_QUERY = `#graphql
  query BulkOpsSampleAppPaginatedProducts($first: Int!, $after: String, $query: String, $includeVariants: Boolean!) {
    products(first: $first, after: $after, query: $query) {
      edges {
        cursor
        node {
          id
          handle
          title
          descriptionHtml
          vendor
          productType
          tags
          status
          createdAt
          updatedAt
          onlineStoreUrl
          seo { title description }
          options { id name position values }
          metafields(first: 20) { edges { node { namespace key type value } } }
          variants(first: 100) @include(if: $includeVariants) {
            edges {
              node {
                id
                title
                sku
                barcode
                price
                compareAtPrice
                position
                availableForSale
                inventoryQuantity
                selectedOptions { name value }
              }
            }
          }
          media(first: 10) {
            edges {
              node {
                id
                mediaContentType
              }
            }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const VARIANTS_BLOCK = `        variants(first: 100) {
          edges {
            node {
              id
              title
              sku
              barcode
              price
              compareAtPrice
              position
              availableForSale
              inventoryQuantity
              selectedOptions { name value }
            }
          }
        }
`;

/**
 * Builds the bulk query passed as the `query` argument to
 * `bulkOperationRunQuery`. Bulk queries don't support pagination args —
 * Shopify walks the whole connection server-side and emits nested
 * connections as separate JSONL lines with `__parentId`.
 *
 * Options:
 * - `createdAtRange`: optional ISO 8601 `{ start, end }` window. When
 *   provided, the `products` connection is filtered to
 *   `created_at:>='<start>' created_at:<='<end>'`. `created_at:` performs
 *   better than `tag:` on Shopify's product search index, so we prefer it
 *   for scoping a query test to the window of a past mutation test, at
 *   the cost of also matching any non-test products created in that window.
 * - `includeVariants`: when false, the heavy `variants(first: 100)` block is
 *   omitted. Cuts payload roughly in half for product-only exports.
 */
export function buildProductsBulkQuery({
  createdAtRange,
  includeVariants,
}: {
  createdAtRange?: { start: string; end: string };
  includeVariants: boolean;
}): string {
  const filter = createdAtRange
    ? `(query: "created_at:>='${createdAtRange.start}' created_at:<='${createdAtRange.end}'")`
    : "";
  const variants = includeVariants ? VARIANTS_BLOCK : "";
  return `query BulkOpsSampleAppProductsBulk {
  products${filter} {
    edges {
      node {
        id
        handle
        title
        descriptionHtml
        vendor
        productType
        tags
        status
        createdAt
        updatedAt
        onlineStoreUrl
        seo { title description }
        options { id name position values }
        metafields(first: 20) { edges { node { namespace key type value } } }
${variants}        media(first: 10) {
          edges {
            node {
              id
              mediaContentType
            }
          }
        }
      }
    }
  }
}`;
}

/** Default bulk query — all products, with variants. Used by the preview. */
export const PRODUCTS_BULK_QUERY = buildProductsBulkQuery({ includeVariants: true });

/**
 * Lightweight count query used to seed the sync pagination runner with a
 * total so the UI can render a real progress bar.
 *
 * `productsCount` on QueryRoot caps its response at 10,000 by default
 * (Shopify's `count` API throws an error if more matches exist than the
 * limit allows). Passing `limit: null` opts into an uncapped count so very
 * large stores don't silently report 10,000. Trade-off: null-limit count is
 * slower on the server because it has to fully resolve instead of short-
 * circuiting at 10k. For the benchmark seed that's fine — we're going to
 * paginate every product anyway, so waiting a second or two to get an
 * accurate total is worth it.
 */
export const PRODUCTS_COUNT_QUERY = `#graphql
  query BulkOpsSampleAppProductsCount($query: String) {
    productsCount(limit: null, query: $query) { count }
  }
`;

/** Sync path: create a single product via admin.graphql() */
export const PRODUCT_CREATE = `#graphql
  mutation BulkOpsSampleAppProductCreate($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product {
        id
        title
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/** Bulk path: mutation string passed to bulkOperationRunMutation */
export const PRODUCT_CREATE_BULK_MUTATION = `mutation BulkOpsSampleAppProductCreate($input: ProductCreateInput!) {
  productCreate(product: $input) {
    product {
      id
      title
    }
    userErrors {
      field
      message
    }
  }
}`;

/** Reserve a staged upload URL for JSONL */
export const STAGED_UPLOADS_CREATE = `#graphql
  mutation BulkOpsSampleAppStagedUploadsCreate($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets {
        url
        resourceUrl
        parameters {
          name
          value
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/** Start a bulk mutation operation */
export const BULK_OPERATION_RUN_MUTATION = `#graphql
  mutation BulkOpsSampleAppBulkOperationRunMutation($mutation: String!, $stagedUploadPath: String!) {
    bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $stagedUploadPath) {
      bulkOperation {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/** Poll a bulk operation by ID (single) */
export const BULK_OPERATION_POLL = `#graphql
  query BulkOpsSampleAppBulkOperationPoll($id: ID!) {
    node(id: $id) {
      ... on BulkOperation {
        id
        status
        errorCode
        objectCount
        rootObjectCount
        fileSize
        url
        createdAt
        completedAt
      }
    }
  }
`;

/** Poll multiple bulk operations by IDs in a single query */
export const BULK_OPERATIONS_POLL = `#graphql
  query BulkOpsSampleAppBulkOperationsPoll($ids: String!) {
    bulkOperations(first: 10, query: $ids) {
      nodes {
        id
        status
        errorCode
        objectCount
        rootObjectCount
        fileSize
        url
        createdAt
        completedAt
      }
    }
  }
`;

/** Check for any currently running bulk mutation operation */
export const CURRENT_BULK_OPERATION = `#graphql
  query BulkOpsSampleAppCurrentBulkOperation {
    currentBulkOperation(type: MUTATION) {
      id
      status
      errorCode
      objectCount
      fileSize
      url
      createdAt
      completedAt
    }
  }
`;

/**
 * List recent bulk operations — both mutations and queries.
 *
 * We deliberately don't filter by `operation_type` here: the bulk ops page
 * shows everything, and the benchmark/cleanup flows use this list to cancel
 * any non-terminal ops before starting their own (both kinds can conflict
 * with a new run since Shopify caps concurrent ops per shop+app).
 */
export const BULK_OPERATIONS_LIST = `#graphql
  query BulkOpsSampleAppBulkOperationsList {
    bulkOperations(first: 250, sortKey: CREATED_AT, reverse: true) {
      nodes {
        id
        status
        type
        objectCount
        rootObjectCount
        createdAt
        completedAt
        errorCode
        fileSize
        url
        partialDataUrl
      }
    }
  }
`;

/** Bulk mutation for deleting products (used by cleanup + nuke). */
export const PRODUCT_DELETE_BULK_MUTATION = `mutation BulkOpsSampleAppProductDelete($input: ProductDeleteInput!) {
  productDelete(input: $input) {
    deletedProductId
    userErrors {
      field
      message
    }
  }
}`;

/** Start a bulk QUERY operation (used to list all products for the nuke option) */
export const BULK_OPERATION_RUN_QUERY = `#graphql
  mutation BulkOpsSampleAppBulkOperationRunQuery($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/** Cancel a running bulk operation */
export const BULK_OPERATION_CANCEL = `#graphql
  mutation BulkOpsSampleAppBulkOperationCancel($id: ID!) {
    bulkOperationCancel(id: $id) {
      bulkOperation {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`;
