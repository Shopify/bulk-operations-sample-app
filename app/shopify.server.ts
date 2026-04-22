import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  LogSeverity,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.April26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  // Silence the "Authenticating admin request" INFO line that the SDK
  // fires on every authenticated request. With the benchmark UI polling
  // `/api/benchmark/poll` at 2s intervals, that was ∼30 log lines per
  // minute for multi-hour runs — pure noise, no actionable signal. Real
  // issues still come through at Warning level and above.
  logger: {
    level: LogSeverity.Warning,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.April26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;

/**
 * Shape we pass around for long-running background tasks. Matches the minimal
 * surface we use from the real admin client.
 */
export type ResilientAdmin = {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

/**
 * Wrap an admin client so long-running background tasks survive an offline
 * access-token rotation.
 *
 * The `admin` returned by `authenticate.admin(request)` closes over the
 * session that existed *at the moment of the HTTP request*. For a
 * long-running background task (our 500k-product benchmarks run for tens of
 * minutes, sometimes hours), that reference can go stale — Shopify rotates
 * offline access tokens on a 24h cadence, and any in-memory session we're
 * holding will start throwing `Missing access token when creating GraphQL
 * client` the moment the stored session changes under us.
 *
 * This wrapper starts by using whatever `admin` you pass in (the common
 * case: tokens don't rotate during a single benchmark, and we can use the
 * fast path — no session-store lookup per call). On a `Missing access
 * token` error it swaps in a freshly-acquired admin via
 * `unauthenticated.admin(shop)`, which internally runs
 * `ensureValidOfflineSession` to read + refresh the current session from
 * the Prisma store, and retries the call. All subsequent calls reuse the
 * refreshed client until it fails the same way again.
 */
export function resilientAdminForShop(
  shop: string,
  initialAdmin: ResilientAdmin,
): ResilientAdmin {
  let current: ResilientAdmin = initialAdmin;

  return {
    async graphql(query, options) {
      try {
        return await current.graphql(query, options);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.toLowerCase().includes("missing access token")) {
          throw err;
        }
        // Token rotated or session evicted — pull a fresh admin client and
        // retry once. Subsequent calls reuse the refreshed client so we
        // don't hammer session storage on every mutation.
        console.warn(
          `[shopify] admin client lost its access token; refreshing session for ${shop}`,
        );
        const { admin } = await shopify.unauthenticated.admin(shop);
        current = admin;
        return await current.graphql(query, options);
      }
    },
  };
}
