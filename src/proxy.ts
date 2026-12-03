import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";
import { killeenDocument } from "./lib/killeen-slice";

/**
 * Signed-in visitors start at search, not the landing page. Checking only
 * that a session cookie exists (no database read) keeps the homepage a
 * static page served from the CDN; a stale cookie just lands on /search,
 * which works signed out too. Signed-in visitors see the yard map at /map,
 * which this proxy does not match.
 */
export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (
    path === "/pricing" ||
    path === "/api/dashboard/viewer" ||
    path.startsWith("/_astro/")
  ) {
    try {
      const { serveGuestPricing } = await import("./server/guest-pricing");
      return (await serveGuestPricing(request)) ?? NextResponse.next();
    } catch {
      return NextResponse.next();
    }
  }
  if (request.nextUrl.pathname.startsWith("/junkyards/")) {
    const document = killeenDocument(request);
    if (!document) return NextResponse.next();

    try {
      const { serveKilleenSlice } = await import("./server/killeen-slice");
      return (await serveKilleenSlice(document)) ?? NextResponse.next();
    } catch {
      return NextResponse.next();
    }
  }
  if (request.nextUrl.pathname.startsWith("/settings")) {
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set(
      "x-settings-return-to",
      request.nextUrl.pathname + request.nextUrl.search,
    );
    return NextResponse.next({ request: { headers: requestHeaders } });
  }
  if (getSessionCookie(request)) {
    return NextResponse.redirect(new URL("/search", request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    "/",
    "/settings/:path*",
    "/api/dashboard/viewer",
    // Next requires literal matchers. Keep this list in sync with the pricing release.
    "/_astro/IoskeleyMono-Medium.BIFrFakf.woff2",
    "/_astro/IoskeleyMono-Regular.BQBQpo9E.woff2",
    "/_astro/PricingPlans.-PxmcgQQ.js",
    "/_astro/Schema.DhzrHun3.js",
    "/_astro/client.B4yf6zP8.js",
    "/_astro/jsx-runtime.CoNu3EF9.js",
    "/_astro/module.Ol8E3rjP.js",
    "/_astro/preload-helper.C_TS3VOc.js",
    "/_astro/public.CozDiqVv.css",
    "/_astro/react-dom.bqWhRKGb.js",
    "/_astro/react.-ZIcGxJ0.js",
    "/_astro/rolldown-runtime.Dl_DZoUm.js",
    {
      source: "/pricing",
      missing: [
        { type: "header", key: "rsc" },
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "next-router-segment-prefetch" },
        { type: "header", key: "next-router-state-tree" },
        { type: "header", key: "next-url" },
        { type: "header", key: "next-action" },
        { type: "header", key: "x-nextjs-data" },
        { type: "query", key: "_rsc" },
      ],
    },
    // Next strips Flight headers and `_rsc` before Proxy sees the request.
    // Matcher predicates run on the original request.
    {
      source: "/junkyards/texas/195-used-auto-parts-killeen/:page(page/2)?",
      missing: [
        { type: "header", key: "rsc" },
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "next-router-segment-prefetch" },
        { type: "header", key: "next-router-state-tree" },
        { type: "header", key: "next-url" },
        { type: "query", key: "_rsc" },
      ],
    },
  ],
};
