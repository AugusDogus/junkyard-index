import { DAY_MS, DORMANT_YARD_PAGE_DAYS } from "@junkyard-index/inventory/yard-freshness";
import {
  bountyOgImagePath,
  parseOgImageRoute,
  socialCardAssetPath,
  type OgImageRoute,
} from "@junkyard-index/marketing/social-card";
import type { Art } from "@junkyard-index/marketing/stand-in/page-art";
import { Clock, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { cardHasSupportedGlyphs, type OgCard } from "../og-image/card.ts";
import {
  buildBountyOgCard,
  buildMakeOgCard,
  buildModelOgCard,
  buildYardOgCard,
} from "../og-image/drawing-select.ts";
import type { createSitePages } from "../site-snapshots/pages.ts";
import { createYardSnapshots, type SnapshotReader } from "../yard-snapshots/reader.ts";
import type { ViewerService } from "./account-worker.ts";
import { defaultEdgeCache, type EdgeCache } from "./document-cache.ts";
import type { readPageArt } from "./drawing-art.ts";
import type { OgImageRenderer } from "./og-image-worker.ts";
import { cancelSiteAssetBody, fetchSiteAsset } from "./site-asset.ts";
import { sharedSitePages } from "./site-page-route.ts";

type Assets = Parameters<typeof readPageArt>[0];

const BOUNTY_CACHE_CONTROL = "public, max-age=3600, s-maxage=3600";
const CATALOG_CACHE_CONTROL = "public, max-age=86400, s-maxage=604800";

const yardSnapshots = createYardSnapshots();

function cacheControlFor(kind: OgImageRoute["kind"], production: boolean): string {
  if (!production) return "private, no-store";

  return kind === "bounty" ? BOUNTY_CACHE_CONTROL : CATALOG_CACHE_CONTROL;
}

function edgeCacheRequest(path: string): Request {
  return new Request(`https://og-image-cache.internal${path}`);
}

const readEdgePng = (path: string, cache: EdgeCache | null): Effect.Effect<Uint8Array | null> => {
  if (!cache) return Effect.succeed(null);

  return Effect.tryPromise({
    try: async () => {
      const hit = await cache.match(edgeCacheRequest(path));

      if (hit?.status === 200) return new Uint8Array(await hit.arrayBuffer());
      await hit?.body?.cancel().catch(() => undefined);

      return null;
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
};

const writeEdgePng = (
  path: string,
  bytes: Uint8Array,
  cacheControl: string,
  cache: EdgeCache | null,
): Effect.Effect<void> => {
  if (!cache || bytes.byteLength === 0) return Effect.void;

  return Effect.tryPromise({
    try: async () =>
      cache.put(
        edgeCacheRequest(path),
        new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "content-type": "image/png",
            "cache-control": cacheControl,
          },
        }),
      ),
    catch: () => undefined,
  }).pipe(Effect.ignore);
};

function pngResponse(
  bytes: Uint8Array,
  method: string,
  cacheControl: string,
): HttpServerResponse.HttpServerResponse {
  const headers = {
    "content-type": "image/png",
    "cache-control": cacheControl,
  };

  return method === "HEAD"
    ? HttpServerResponse.empty({ status: 200, headers })
    : HttpServerResponse.uint8Array(bytes, { status: 200, headers });
}

const fallbackSocialCard = (assets: Assets, origin: URL, method: string) =>
  fetchSiteAsset(assets, origin, socialCardAssetPath, method).pipe(
    Effect.flatMap((response) => {
      if (response.status !== 200) {
        return cancelSiteAssetBody(response).pipe(
          Effect.as(HttpServerResponse.empty({ status: 503 })),
        );
      }

      return Effect.succeed(
        HttpServerResponse.fromWeb(response).pipe(
          HttpServerResponse.setHeader("cache-control", "private, no-store"),
        ),
      );
    }),
    Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
  );

type CardResolution =
  | { readonly kind: "card"; readonly card: OgCard }
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "not_found" }
  | { readonly kind: "fallback" };

function readyOrFallback(card: OgCard | null): CardResolution {
  if (card === null || !cardHasSupportedGlyphs(card)) return { kind: "fallback" };

  return { kind: "card", card };
}

const resolveOgCard = Effect.fnUntraced(function* (
  route: OgImageRoute,
  deps: {
    readonly account: Pick<ViewerService, "readPublicBountyOg">;
    readonly snapshots: SnapshotReader;
    readonly assets: Assets;
    readonly origin: URL;
    readonly path: string;
    readonly yardMemory?: ReturnType<typeof createYardSnapshots> | undefined;
    readonly siteMemory?: ReturnType<typeof createSitePages> | undefined;
    readonly artCache?: Map<string, Art> | undefined;
  },
): Effect.fn.Return<CardResolution> {
  if (route.kind === "bounty") {
    const result = yield* deps.account
      .readPublicBountyOg(route.id)
      .pipe(Effect.catch(() => Effect.succeed({ ok: false as const, status: 503 as const })));

    if (!result.ok) return { kind: "fallback" };

    if (result.bounty === null) return { kind: "not_found" };

    const canonicalPath = bountyOgImagePath(result.bounty.id, result.bounty);

    if (canonicalPath !== null && canonicalPath !== deps.path) {
      return { kind: "redirect", location: canonicalPath };
    }

    const baseBountyCard = {
      kind: "bounty",
      partName: result.bounty.partName,
      yearMin: result.bounty.yearMin,
      yearMax: result.bounty.yearMax,
      make: result.bounty.make,
      model: result.bounty.model,
      bountyCents: result.bounty.bountyCents,
      city: result.bounty.destinationCity,
      state: result.bounty.destinationState,
    } as const satisfies OgCard;

    if (!cardHasSupportedGlyphs(baseBountyCard)) return { kind: "fallback" };

    const card = yield* buildBountyOgCard(
      baseBountyCard,
      deps.assets,
      deps.origin,
      deps.artCache,
    ).pipe(Effect.catch(() => Effect.succeed(baseBountyCard)));

    return readyOrFallback(card);
  }

  if (route.kind === "yard") {
    const yards = deps.yardMemory ?? yardSnapshots;
    const yardPath = `/junkyards/${route.stateSlug}/${route.yardSlug}`;

    const index = yield* yards
      .readIndex(deps.snapshots)
      .pipe(Effect.catch(() => Effect.succeed(null)));

    if (index === null) return { kind: "fallback" };

    const entry = index.yards[yardPath];

    if (!entry) return { kind: "not_found" };

    if (!entry.content) return { kind: "fallback" };

    const stored = yield* yards
      .readContext(deps.snapshots, entry.content.context)
      .pipe(Effect.catch(() => Effect.succeed(null)));

    if (stored === null) return { kind: "fallback" };

    if (entry.hidden) {
      const now = yield* Clock.currentTimeMillis;
      const sinceAt = stored.checkedAt ?? stored.yard.check?.at ?? stored.yard.publishedAt;

      if (sinceAt === null || now - sinceAt > DORMANT_YARD_PAGE_DAYS * DAY_MS) {
        return { kind: "not_found" };
      }
    }

    const card = yield* buildYardOgCard(
      {
        name: stored.yard.name,
        city: stored.yard.city,
        state: stored.yard.state,
        yardKey: `${stored.yard.source}:${stored.yard.code}`,
      },
      deps.assets,
      deps.origin,
      deps.artCache,
    ).pipe(Effect.catch(() => Effect.succeed(null)));

    return readyOrFallback(card);
  }

  const pages = deps.siteMemory ?? sharedSitePages;

  const pagePath =
    route.kind === "make"
      ? `/cars/${route.makeSlug}`
      : `/cars/${route.makeSlug}/${route.modelSlug}`;

  const answer = yield* pages
    .answer(deps.snapshots, pagePath)
    .pipe(Effect.catch(() => Effect.succeed("unavailable" as const)));

  if (answer === "unavailable") return { kind: "fallback" };

  if (answer === null || answer.kind !== "page") return { kind: "not_found" };

  if (route.kind === "make" && answer.page.kind === "make") {
    const card = yield* buildMakeOgCard(
      answer.page.page,
      deps.assets,
      deps.origin,
      deps.artCache,
    ).pipe(Effect.catch(() => Effect.succeed(null)));

    return readyOrFallback(card);
  }

  if (route.kind === "model" && answer.page.kind === "model") {
    const card = yield* buildModelOgCard(
      answer.page.page,
      deps.assets,
      deps.origin,
      deps.artCache,
    ).pipe(Effect.catch(() => Effect.succeed(null)));

    return readyOrFallback(card);
  }

  return { kind: "not_found" };
});

export interface ServeOgImageDeps {
  readonly account: Pick<ViewerService, "readPublicBountyOg">;
  readonly ogImage: OgImageRenderer;
  readonly snapshots: SnapshotReader;
  readonly assets: Assets;
  readonly origin: URL;
  readonly path: string;
  readonly method: string;
  readonly production: boolean;
  readonly cache?: EdgeCache | null | undefined;
  readonly yardMemory?: ReturnType<typeof createYardSnapshots> | undefined;
  readonly siteMemory?: ReturnType<typeof createSitePages> | undefined;
  readonly artCache?: Map<string, Art> | undefined;
}

/**
 * Serves versioned dynamic Open Graph PNGs (`/og/v1/...`).
 * Strictly validates paths and confirms entity existence before calling the renderer.
 */
export const serveOgImage = Effect.fnUntraced(function* (deps: ServeOgImageDeps) {
  if (deps.method !== "GET" && deps.method !== "HEAD") {
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
  }

  const route = parseOgImageRoute(deps.path);

  if (route === null) {
    return HttpServerResponse.empty({
      status: 404,
      headers: { "cache-control": "private, no-store" },
    });
  }

  const cache = deps.production
    ? deps.cache === undefined
      ? defaultEdgeCache()
      : deps.cache
    : null;

  const cacheControl = cacheControlFor(route.kind, deps.production);

  if (cache) {
    const cached = yield* readEdgePng(deps.path, cache);

    if (cached !== null) return pngResponse(cached, deps.method, cacheControl);
  }

  const resolved = yield* resolveOgCard(route, deps);

  if (resolved.kind === "not_found") {
    return HttpServerResponse.empty({
      status: 404,
      headers: { "cache-control": "private, no-store" },
    });
  }

  if (resolved.kind === "redirect") {
    return HttpServerResponse.empty({
      status: 302,
      headers: {
        location: resolved.location,
        "cache-control": "private, no-store",
      },
    });
  }

  if (resolved.kind === "fallback") {
    // Temporary lookup/art failure or unsupported non-Latin glyphs: serve shared card uncached.
    return yield* fallbackSocialCard(deps.assets, deps.origin, deps.method);
  }

  const rendered = yield* deps.ogImage
    .renderCard(resolved.card)
    .pipe(Effect.catch(() => Effect.succeed(null)));

  if (rendered === null) {
    // Confirmed real entity, but renderer failed: fall back to shared social-card-v2.png uncached.
    return yield* fallbackSocialCard(deps.assets, deps.origin, deps.method);
  }

  if (cache) {
    yield* writeEdgePng(deps.path, rendered, cacheControl, cache);
  }

  return pngResponse(rendered, deps.method, cacheControl);
});
