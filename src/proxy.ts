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
  if (!isDecodable(path)) {
    // Next decodes dynamic params before page code runs and answers 500 when
    // that throws (/chains/%FF). An underscore folder is never a route, so
    // this rewrite always renders the not-found page with a 404.
    return NextResponse.rewrite(new URL("/_malformed-path", request.url));
  }
  if (path === "/terms") {
    const document = process.env.JUNKYARD_ASTRO_TERMS_PATH;
    if (
      !document ||
      (request.method !== "GET" && request.method !== "HEAD") ||
      request.headers.has("authorization") ||
      getSessionCookie(request)
    )
      return NextResponse.next();

    const destination = request.nextUrl.clone();
    destination.pathname = document;
    return NextResponse.rewrite(destination);
  }
  if (path === "/pricing" || path === "/api/dashboard/viewer") {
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
  if (path === "/" && getSessionCookie(request)) {
    return NextResponse.redirect(new URL("/search", request.url));
  }
  return NextResponse.next();
}

function isDecodable(path: string): boolean {
  try {
    decodeURIComponent(path);
    return true;
  } catch {
    return false;
  }
}

export const config = {
  matcher: [
    "/",
    // Only paths with a percent escape can fail to decode.
    "/:path(.*%.*)",
    "/settings/:path*",
    "/api/dashboard/viewer",
    {
      source: "/terms",
      missing: [
        { type: "header", key: "rsc" },
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "next-router-segment-prefetch" },
        { type: "header", key: "next-router-state-tree" },
        { type: "header", key: "next-url" },
        { type: "header", key: "next-action" },
        { type: "header", key: "x-nextjs-data" },
        { type: "header", key: "authorization" },
        { type: "query", key: "_rsc" },
        { type: "cookie", key: "better-auth.session_token" },
        { type: "cookie", key: "__Secure-better-auth.session_token" },
        { type: "cookie", key: "better-auth-session_token" },
        { type: "cookie", key: "__Secure-better-auth-session_token" },
      ],
    },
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
