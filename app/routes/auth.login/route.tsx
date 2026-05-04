import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";

import prisma from "../../db.server";
import { login } from "../../shopify.server";
import { loginErrorMessage } from "./error.server";

/**
 * Best-effort recovery of the shop domain when a user lands here without
 * a `shop` query param. The embedded admin sometimes reloads the iframe
 * with a URL stripped of App Bridge params (iframe eviction, admin
 * re-mount, a stale tab reopened from history, etc.). In those cases
 * the app is still installed and we have a valid offline session in the
 * DB — we just don't know which shop the current request belongs to.
 *
 * Priorities, most specific to least:
 *
 *   1. `shop` search param on the current URL (handled by `login()`
 *      itself — if this is set, we never get this far).
 *   2. `shop` cookie: the Shopify SDK sets a shop-scoped cookie during
 *      the auth handshake on same-origin (non-embedded) flows. Not
 *      always present, but free to check.
 *   3. Referer header pointing at a *.myshopify.com admin URL.
 *   4. If we have exactly ONE offline session stored, use that shop.
 *      Safe because a single-install app can only belong to that one
 *      shop; multi-install deployments will skip this and fall through
 *      to the manual form.
 *
 * Returns the shop domain if recovered, or null.
 */
async function inferShopFromRequest(
  request: Request,
): Promise<string | null> {
  // Cookie: Shopify SDK may have left a "shop" cookie from a previous
  // visit. Cheap string parse, no PII exposure risk.
  const cookieHeader = request.headers.get("cookie") ?? "";
  const shopCookieMatch = cookieHeader.match(/(?:^|;\s*)shop=([^;]+)/);
  if (shopCookieMatch?.[1]) {
    const cookieShop = decodeURIComponent(shopCookieMatch[1]);
    if (/\.myshopify\.com$/.test(cookieShop)) return cookieShop;
  }

  // Referer: if the user came from the Shopify admin, the referer is
  // `https://admin.shopify.com/store/<handle>` or the legacy
  // `https://<shop>.myshopify.com/admin`. Extract either shape.
  const referer = request.headers.get("referer") ?? "";
  try {
    const refUrl = new URL(referer);
    if (refUrl.hostname.endsWith(".myshopify.com")) {
      return refUrl.hostname;
    }
    if (
      refUrl.hostname === "admin.shopify.com" &&
      /^\/store\/([^/]+)/.test(refUrl.pathname)
    ) {
      const handle = refUrl.pathname.match(/^\/store\/([^/]+)/)?.[1];
      if (handle) return `${handle}.myshopify.com`;
    }
  } catch {
    // Bad referer — ignore.
  }

  // Single-install fallback: if there's exactly one offline session on
  // this instance, use it. Multi-shop deployments will have >1 row and
  // we skip this rather than guess wrong.
  const sessions = await prisma.session.findMany({
    where: { isOnline: false },
    select: { shop: true },
    take: 2,
  });
  if (sessions.length === 1) return sessions[0]!.shop;

  return null;
}

/**
 * If we can figure out the shop, redirect straight into the OAuth path
 * so the user lands back in the embedded admin without ever seeing the
 * "Log in / Shop domain" form. This is the common case: the app is
 * installed, the session is fine, the iframe just lost its params.
 *
 * `login()` itself handles the form-submit case — when `shop` is set
 * (via query string or POST body) it throws a redirect to the
 * OAuth/install URL. Here we just pre-populate the query string and
 * hand off, so callers see the same redirect.
 */
async function maybeAutoRecover(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.searchParams.get("shop")) return null; // let login() handle it

  const shop = await inferShopFromRequest(request);
  if (!shop) return null;

  // Build a new URL with `shop=...` and let `login()` do its normal
  // thing. We call it directly and surface the thrown redirect; on any
  // unexpected error we let the caller fall through to the form.
  url.searchParams.set("shop", shop);
  const redirected = new Request(url.toString(), request);
  try {
    await login(redirected);
    return null; // login returned an error object rather than redirecting
  } catch (response) {
    if (response instanceof Response) return response;
    return null;
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const recovered = await maybeAutoRecover(request);
  if (recovered) throw recovered;

  const errors = loginErrorMessage(await login(request));

  return { errors };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const errors = loginErrorMessage(await login(request));

  return {
    errors,
  };
};

export default function Auth() {
  const loaderData = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const [shop, setShop] = useState("");
  const { errors } = actionData || loaderData;

  return (
    <AppProvider embedded={false}>
      <s-page>
        <Form method="post">
        <s-section heading="Log in">
          <s-text-field
            name="shop"
            label="Shop domain"
            details="example.myshopify.com"
            value={shop}
            onChange={(e) => setShop(e.currentTarget.value)}
            autocomplete="on"
            error={errors.shop}
          ></s-text-field>
          <s-button type="submit">Log in</s-button>
        </s-section>
        </Form>
      </s-page>
    </AppProvider>
  );
}
