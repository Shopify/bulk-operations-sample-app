/**
 * GraphQL mutations and queries for the benchmark app.
 *
 * Two forms of productCreate exist:
 * - PRODUCT_CREATE: tagged template for admin.graphql() in the sync path
 * - PRODUCT_CREATE_BULK_MUTATION: plain string for bulkOperationRunMutation's mutation param
 */

/** Sync path: create a single product via admin.graphql() */
export const PRODUCT_CREATE = `#graphql
  mutation productCreate($product: ProductCreateInput!) {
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
export const PRODUCT_CREATE_BULK_MUTATION = `mutation productCreate($input: ProductCreateInput!) {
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
  mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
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
  mutation bulkOperationRunMutation($mutation: String!, $stagedUploadPath: String!) {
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
  query bulkOperationPoll($id: ID!) {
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
  query bulkOperationsPoll($ids: String!) {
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
  query currentBulkOperation {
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

/** List recent bulk mutation operations */
export const BULK_OPERATIONS_LIST = `#graphql
  query bulkOperationsList {
    bulkOperations(first: 250, sortKey: CREATED_AT, reverse: true, query: "operation_type:mutation") {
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
      }
    }
  }
`;

/** Cancel a running bulk operation */
export const BULK_OPERATION_CANCEL = `#graphql
  mutation bulkOperationCancel($id: ID!) {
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
