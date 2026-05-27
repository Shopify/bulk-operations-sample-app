import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  LogSeverity,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import {
  shopifyApi,
  Session,
  LogSeverity as ApiLogSeverity,
} from "@shopify/shopify-api";
import "@shopify/shopify-api/adapters/node";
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
  userAgentPrefix: "Bulk Ops Sample App",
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
 * Direct handle to the lower-level shopify-api instance. `shopifyApp()`
 * doesn't expose its internal `api` so we build one with the same
 * credentials — this gives us access to `api.auth.refreshToken`, which
 * the high-level SDK only calls conditionally (when the stored session's
 * declared `expires` is within 5 minutes). We need to force a real OAuth
 * refresh when Shopify has invalidated a token server-side even though
 * our stored `expires` timestamp says otherwise.
 */
const api = shopifyApi({
  apiKey: process.env.SHOPIFY_API_KEY || "",
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.April26,
  scopes: process.env.SCOPES?.split(","),
  hostName: (process.env.SHOPIFY_APP_URL || "").replace(/^https?:\/\//, ""),
  isEmbeddedApp: true,
  logger: { level: ApiLogSeverity.Warning },
});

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

/** Max refresh attempts before giving up on an auth-failed request. */
const MAX_REFRESH_ATTEMPTS = 3;
/** Backoff between refresh attempts. Exponential: 500ms, 1s, 2s. */
const REFRESH_BACKOFF_MS = [500, 1000, 2000];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Force a real OAuth refresh of the offline session for `shop`.
 *
 * The high-level SDK's `unauthenticated.admin(shop)` only triggers an
 * actual OAuth refresh when the stored session's declared `expires` is
 * within 5 minutes. That's fine for the "token is about to expire"
 * case, but Shopify can invalidate a token server-side *before* its
 * declared expiry (admin revokes it, scope changes, Shopify rotates
 * for security, etc.). In those cases the high-level helper would just
 * re-read the stale token from storage and we'd get 401 again.
 *
 * This bypasses the conditional and calls `api.auth.refreshToken`
 * directly, using the stored `refreshToken` to mint a brand-new access
 * token. Writes the refreshed Session back to storage so every other
 * caller picks up the new credentials on their next load.
 *
 * Throws if there's no stored session (app uninstalled), no refresh
 * token (session predates `expiringOfflineAccessTokens: true`), or if
 * the OAuth exchange itself fails (refresh token revoked, etc.).
 */
async function forceRefreshOfflineSession(shop: string): Promise<Session> {
  const sessionId = api.session.getOfflineId(shop);
  const stored = await shopify.sessionStorage.loadSession(sessionId);
  if (!stored) {
    throw new Error(
      `No stored offline session for ${shop} — app may have been uninstalled.`,
    );
  }
  if (!stored.refreshToken) {
    throw new Error(
      `Offline session for ${shop} has no refresh_token — cannot recover.`,
    );
  }
  const { session } = await api.auth.refreshToken({
    shop,
    refreshToken: stored.refreshToken,
  });
  await shopify.sessionStorage.storeSession(session);
  return session;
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
 * Wrapped in `resilientAdminForShop` so a mid-run auth failure triggers
 * a forced OAuth refresh with retries instead of aborting the benchmark.
 */
export async function adminForBackgroundTask(
  shop: string,
): Promise<ResilientAdmin> {
  const { admin } = await shopify.unauthenticated.admin(shop);
  return resilientAdminForShop(shop, admin);
}

/**
 * Wrap an admin client so long-running background tasks survive a
 * mid-run auth failure — *even when the stored token's `expires`
 * timestamp says it's still valid*.
 *
 * On an auth failure detected by `isAuthFailure`, we loop up to
 * `MAX_REFRESH_ATTEMPTS` times:
 *
 *   1. Force a real OAuth refresh via `api.auth.refreshToken` (bypasses
 *      the high-level SDK's "only refresh within 5min of expiry" check).
 *   2. Build a fresh admin client from the refreshed session.
 *   3. Retry the GraphQL call.
 *
 * Between attempts we back off 500ms / 1s / 2s so a transient OAuth
 * blip doesn't burn all three attempts in a single spin. All callers
 * waiting on an in-flight refresh get the same refreshed admin via the
 * `inFlightRefresh` promise (no stampede on concurrent 401s).
 *
 * We only fail the request after all refreshes fail — matches the
 * user's requirement: "fail only if we can't refresh 3 times".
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

  async function refreshOnce(attempt: number): Promise<ResilientAdmin> {
    if (inFlightRefresh) return inFlightRefresh;
    inFlightRefresh = (async () => {
      console.warn(
        `[shopify] auth failure on ${shop} — forcing OAuth refresh ` +
          `(attempt ${attempt + 1}/${MAX_REFRESH_ATTEMPTS})`,
      );
      // Force a real OAuth exchange — don't trust the stored `expires`.
      const refreshedSession = await forceRefreshOfflineSession(shop);
      // Build a new admin client from the freshly-minted session. This
      // path bypasses `ensureValidOfflineSession` (which would re-check
      // expiry), because we just wrote the refreshed session back to
      // storage and know it's valid.
      const { admin } = await shopify.unauthenticated.admin(
        refreshedSession.shop,
      );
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
        // Refresh-and-retry loop. Keep going as long as each failure is
        // still an auth failure; bail on any other kind of error.
        let lastErr: unknown = err;
        for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt++) {
          try {
            const refreshed = await refreshOnce(attempt);
            return await refreshed.graphql(query, options);
          } catch (retryErr) {
            lastErr = retryErr;
            if (!isAuthFailure(retryErr)) {
              // Non-auth failure from the retry — stop looping and surface
              // it; caller's own retry/error logic should handle it.
              throw retryErr;
            }
            const backoff = REFRESH_BACKOFF_MS[attempt] ?? 2000;
            console.warn(
              `[shopify] refresh attempt ${attempt + 1} for ${shop} ` +
                `failed (${(retryErr as Error).message ?? retryErr}); ` +
                `backing off ${backoff}ms`,
            );
            await sleep(backoff);
          }
        }
        // Exhausted all refresh attempts.
        console.error(
          `[shopify] Gave up after ${MAX_REFRESH_ATTEMPTS} refresh attempts for ${shop}`,
        );
        throw lastErr;
      }
    },
  };
}
