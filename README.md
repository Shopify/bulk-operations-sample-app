# Bulk Operations Sample App

A Shopify app that demonstrates performance of Bulk Operations [queries](https://shopify.dev/docs/api/usage/bulk-operations/queries)
and [mutations](https://shopify.dev/docs/api/usage/bulk-operations/imports), side-by-side against synchronous API invocation.

## Usage

> [!IMPORTANT]
> This app is intended for development stores. Running large mutation tests
> against a production store will create thousands of draft products.

1. Install the [Shopify CLI](https://shopify.dev/docs/api/shopify-cli#installation).
2. Initialize an app, using this repo as a template:

   ```shell
   shopify app init --template https://github.com/Shopify/bulk-operations-sample-app
   ```

3. Run the app:

   ```shell
   shopify app dev
   ```

   Press **P** to open the install URL, install on a development store,
   and the app's landing page will appear.

4. Pick **Bulk Mutation Test** or **Bulk Query Test** from the landing
   page, configure the run, and click **Run Test**.

## Feedback and issues

Please post questions, bug reports, and feedback as a new topic in the
[Shopify Dev Community](https://community.shopify.dev/new-topic?category=graphql-troubleshooting&title=%5BBulk%20Operations%20Sample%20App%5D%20).
