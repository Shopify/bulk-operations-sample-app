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
 * Detect auth failures that a session refresh can fix.
 *
 * Two cases we care about:
 *
 * 1. `Missing access token when creating GraphQL client` — thrown at
 *    client-construction time by shopify-api when `session.accessToken`
 *    is falsy. Happens when something in the storage layer has already
 *    cleared/rotated the stored token.
 *
 * 2. `Received an error response (401 Unauthorized) from Shopify` —
 *    thrown at request time when Shopify rejects the token over the
 *    wire. This can happen when Shopify rotated the token on its side
 *    and our cached admin client still holds a reference to the
 *    pre-rotation access token. The SDK surfaces it as a generic
 *    HttpResponseError with `.code === 401`.
 *
 * Paired with `adminForBackgroundTask` (which always starts from the
 * offline session) this is a safety net for mid-run rotations.
 */
function isAuthFailure(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("missing access token")) return true;
  // The SDK's HttpResponseError includes code; fall back to message sniffing
  // when we can't read it directly (e.g. wrapped/re-thrown errors).
  const code = (err as { code?: number } | undefined)?.code;
  if (code === 401) return true;
  if (msg.includes("401 unauthorized") || msg.includes("(401")) return true;
  if (msg.includes("graphql client: unauthorized")) return true;
  return false;
}

/**
 * Build an admin client for a long-running background task.
 *
 * **Always uses the app's offline session.** Never inherits the admin
 * client that came back from `authenticate.admin(request)` — that one is
 * tied to the HTTP request's session token, which has a lifetime scoped
 * to the user's browser tab and can rotate out from under us during a
 * multi-hour benchmark. An offline session (the one created at app
 * install, refreshable via `refresh_token`) is what background work
 * should be using.
 *
 * `unauthenticated.admin(shop)` internally calls
 * `ensureValidOfflineSession`, which reads the offline session from the
 * Prisma session store and refreshes via OAuth if it's within 5 minutes
 * of expiry. That's the right surface for a background task: long-lived
 * token, built-in refresh, no dependency on the user's browser session.
 *
 * The returned client is wrapped in the same `resilientAdmin` retry
 * shell below so a mid-run token rotation (rare but possible — e.g.
 * admin revokes the token, Shopify invalidates server-side) still has a
 * last-ditch recovery path.
 */
export async function adminForBackgroundTask(
  shop: string,
): Promise<ResilientAdmin> {
  const { admin } = await shopify.unauthenticated.admin(shop);
  return resilientAdminForShop(shop, admin);
}

/**
 * Wrap an admin client so long-running background tasks survive a
 * mid-run auth failure.
 *
 * Starts by using whatever `admin` you pass in. On an auth failure of
 * either shape detected by `isAuthFailure`, it re-fetches a fresh
 * offline admin via `unauthenticated.admin(shop)` and retries the call
 * once. All subsequent calls reuse the refreshed client so we don't
 * hammer session storage on every mutation.
 *
 * If you're starting a new background task, prefer
 * `adminForBackgroundTask(shop)` — it already wraps the offline admin
 * in this retry shell. This function is still exported for the rare
 * case where you already have an admin client and want to harden it.
 */
export function resilientAdminForShop(
  shop: string,
  initialAdmin: ResilientAdmin,
): ResilientAdmin {
  let current: ResilientAdmin = initialAdmin;
  // Debounce refreshes: if 50 concurrent workers all hit 401 at once,
  // we only want one session-store refresh, not 50. Reuses the in-flight
  // promise so late callers get the new admin without stampeding.
  let inFlightRefresh: Promise<ResilientAdmin> | null = null;

  async function refresh(): Promise<ResilientAdmin> {
    if (inFlightRefresh) return inFlightRefresh;
    inFlightRefresh = (async () => {
      console.warn(
        `[shopify] admin client auth failed; refreshing offline session for ${shop}`,
      );
      const { admin } = await shopify.unauthenticated.admin(shop);
      current = admin;
      return admin;
    })();
    try {
      return await inFlightRefresh;
    } finally {
      inFlightRefresh = null;
    }
  }

  return {
    async graphql(query, options) {
      try {
        return await current.graphql(query, options);
      } catch (err) {
        if (!isAuthFailure(err)) throw err;
        const refreshed = await refresh();
        // Single retry; don't loop. If the refreshed admin also fails,
        // surface the error so caller-side retry/error handling behaves
        // the same as it would without the wrapper.
        return await refreshed.graphql(query, options);
      }
    },
  };
}
