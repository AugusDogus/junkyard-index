import { readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { RpcCallError } from "alchemy/Rpc";
import {
  bountyOgImagePath,
  carMakeOgImagePath,
  carModelOgImagePath,
  socialCardAssetPath,
  yardOgImagePath,
} from "@junkyard-index/marketing/social-card";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import type { PublicBountyOg } from "../bounties/store.ts";
import { buildOgSvg, type OgCard } from "../og-image/card.ts";
import { buildModelOgCard } from "../og-image/drawing-select.ts";
import { renderOgCardToPng } from "../og-image/render.ts";
import { SiteSnapshotFormat } from "../site-snapshots/format.ts";
import { createSitePages } from "../site-snapshots/pages.ts";
import { YardSnapshotFormat } from "../yard-snapshots/format.ts";
import { createYardSnapshots, type SnapshotReader } from "../yard-snapshots/reader.ts";
import type { EdgeCache } from "./document-cache.ts";
import { serveOgImage } from "./og-image-route.ts";
import type { OgImageRenderer } from "./og-image-worker.ts";

const ORIGIN = new URL("https://junkyardindex.com");
const BOUNTY_ID = "550e8400-e29b-41d4-a716-446655440000";
const MISSING_BOUNTY_ID = "550e8400-e29b-41d4-a716-446655440099";

const drawingsDir = path.resolve(
  import.meta.dir,
  "../../../../marketing/dist/client/build-data/drawings",
);

const sharedSocialCardBytes = new Uint8Array(
  readFileSync(path.resolve(import.meta.dir, "../../../../marketing/public/social-card.png")),
);

const SAMPLE_BOUNTY: PublicBountyOg = {
  id: BOUNTY_ID,
  status: "open",
  partName: "Tailgate Latch Assembly",
  yearMin: 2004,
  yearMax: 2008,
  make: "Ford",
  model: "F-150",
  bountyCents: 15000,
  destinationCity: "Austin",
  destinationState: "TX",
};

function makeAssets(options?: { readonly includeDrawings?: boolean }) {
  const includeDrawings = options?.includeDrawings ?? true;

  return {
    fetch: async (request: Request) => {
      const pathname = new URL(request.url).pathname;

      if (pathname === socialCardAssetPath) {
        return new Response(sharedSocialCardBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }

      if (includeDrawings && pathname.startsWith("/build-data/drawings/")) {
        const full = path.join(drawingsDir, path.basename(pathname));

        try {
          return new Response(readFileSync(full, "utf8"), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        } catch {
          return new Response(null, { status: 404 });
        }
      }

      return new Response(null, { status: 404 });
    },
  };
}

function makeMemoryEdgeCache() {
  const entries = new Map<string, Response>();

  const cache: EdgeCache = {
    match: async (request) => {
      const found = entries.get(request.url);

      return found ? found.clone() : undefined;
    },
    put: async (request, response) => {
      entries.set(request.url, response.clone());
    },
  };

  return { cache, entries };
}

function makeSnapshotFixture(): SnapshotReader {
  const yardContextKey = "yard-snapshots/v1/context-austin.json";
  const fordMakePath = "/cars/ford";
  const fordF150Path = "/cars/ford/f-150";
  const makeShard = SiteSnapshotFormat.shardOf(fordMakePath);
  const modelShard = SiteSnapshotFormat.shardOf(fordF150Path);

  const carKeys = Array.from(
    { length: SiteSnapshotFormat.shards },
    (_, index) => `site-snapshots/v2/cars-${index}.json`,
  );

  const fordMake = {
    key: "ford",
    name: "Ford",
    slug: "ford",
    count: 420,
    current: 22,
    stale: null,
    totalYards: 22,
    latest: null,
    indexable: true,
    models: [
      {
        name: "F-150",
        slug: "f-150",
        title: "Ford F-150",
        count: 180,
        minYear: 2004,
        maxYear: 2014,
        indexable: true,
      },
      {
        name: "Explorer",
        slug: "explorer",
        title: "Ford Explorer",
        count: 120,
        minYear: 2002,
        maxYear: 2012,
        indexable: true,
      },
      {
        name: "Mustang",
        slug: "mustang",
        title: "Ford Mustang",
        count: 120,
        minYear: 2005,
        maxYear: 2014,
        indexable: true,
      },
    ],
    topYards: [],
  };

  const fordModel = {
    make: { name: "Ford", slug: "ford" },
    model: {
      name: "F-150",
      slug: "f-150",
      title: "Ford F-150",
      count: 180,
      minYear: 2004,
      maxYear: 2014,
      indexable: true,
    },
    yards: [],
    arrivals: [],
    siblings: [],
    bodyTypes: { sample: "crew" },
  };

  const objects = new Map<string, string>([
    [
      YardSnapshotFormat.indexKey,
      JSON.stringify({
        revision: "rev-1",
        committedAt: Date.now(),
        taxonomy: "yard-snapshots/v1/taxonomy.json",
        directory: "yard-snapshots/v1/directory.json",
        yards: {
          "/junkyards/texas/pick-n-pull-austin": {
            source: "row52",
            code: "austin",
            marker: "m1",
            hidden: false,
            content: {
              context: yardContextKey,
              cars: "yard-snapshots/v1/cars-austin.json",
            },
          },
        },
        redirects: {},
        stuck: [],
        syncedAt: Date.now(),
      }),
    ],
    [
      yardContextKey,
      JSON.stringify({
        yard: {
          source: "row52",
          code: "austin",
          name: "Pick-n-Pull Austin",
          city: "Austin",
          state: "TX",
          operator: "Pick-n-Pull",
          lat: 30.2672,
          lng: -97.7431,
          address: "123 Private Yard St",
          postalCode: "78701",
          phone: "512-555-0199",
          website: null,
          mapsUrl: "https://maps.google.com/?q=austin",
          appleMapsUrl: "https://maps.apple.com/?q=austin",
          service: "self_service",
          headline: "Austin yard",
          count: 420,
          check: null,
          publishedAt: Date.now(),
          departedAt: null,
          path: {
            slug: "pick-n-pull-austin",
            href: "/junkyards/texas/pick-n-pull-austin",
            region: { name: "Texas", slug: "texas", abbr: "TX", country: "US" },
          },
          dormant: null,
        },
        checkedAt: Date.now(),
        checkUnknown: false,
        nearby: [],
        chain: null,
      }),
    ],
    [
      SiteSnapshotFormat.indexKey,
      JSON.stringify({
        revision: "rev-1",
        release: 1,
        builtAt: Date.now(),
        carsAt: Date.now(),
        objects: {
          directory: "site-snapshots/v2/directory.json",
          landing: "site-snapshots/v2/landing.json",
          overview: "site-snapshots/v2/overview.json",
          carSitemap: "site-snapshots/v2/car-sitemap.json",
          routes: "site-snapshots/v2/routes.json",
        },
        cars: carKeys,
      }),
    ],
    [
      "site-snapshots/v2/routes.json",
      JSON.stringify({
        makes: { live: [{ key: "ford", slug: "ford" }], retired: {} },
        models: {
          makes: [
            {
              key: "ford",
              slug: "ford",
              name: "Ford",
              models: [{ key: "f-150", slug: "f-150" }],
            },
          ],
          retired: {},
        },
      }),
    ],
  ]);

  for (let i = 0; i < SiteSnapshotFormat.shards; i++) {
    objects.set(
      `site-snapshots/v2/cars-${i}.json`,
      JSON.stringify({
        makes: i === makeShard ? [fordMake] : [],
        models: i === modelShard ? [fordModel] : [],
      }),
    );
  }

  return {
    read: (key: string) =>
      Effect.succeed(
        objects.has(key) ? new Uint8Array(gzipSync(Buffer.from(objects.get(key) ?? ""))) : null,
      ),
  };
}

describe("serveOgImage route", () => {
  test("returns 404 for malformed or nonexistent paths without invoking the renderer", async () => {
    let renderCalls = 0;
    let dbCalls = 0;

    const ogImage: OgImageRenderer = {
      renderCard: (card) =>
        Effect.promise(async () => {
          renderCalls += 1;

          return renderOgCardToPng(card);
        }),
    };

    const account = {
      readPublicBountyOg: (_id: string) =>
        Effect.sync(() => {
          dbCalls += 1;

          return { ok: true as const, bounty: null };
        }),
    };

    const snapshots = makeSnapshotFixture();
    const assets = makeAssets();

    for (const invalidPath of [
      "/og/v1/bounty/not-a-uuid.png",
      `/og/v1/bounty/${BOUNTY_ID}.png`,
      `/og/v1/bounty/${BOUNTY_ID}/badtoken.png`,
      "/og/v1/yard/Texas/bad.png",
      "/og/v1/make/../etc.png",
      "/og/v1/unknown/foo.png",
    ]) {
      const res = await Effect.runPromise(
        serveOgImage({
          account,
          ogImage,
          snapshots,
          assets,
          origin: ORIGIN,
          path: invalidPath,
          method: "GET",
          production: true,
          cache: null,
          yardMemory: createYardSnapshots(),
          siteMemory: createSitePages(),
        }),
      );

      expect(res.status).toBe(404);
    }

    expect(dbCalls).toBe(0);
    expect(renderCalls).toBe(0);

    for (const missingPath of [
      bountyOgImagePath(MISSING_BOUNTY_ID, SAMPLE_BOUNTY) ?? "",
      yardOgImagePath("texas", "nonexistent-yard") ?? "",
      carMakeOgImagePath("nonexistent-make") ?? "",
      carModelOgImagePath("ford", "nonexistent-model") ?? "",
    ]) {
      const res = await Effect.runPromise(
        serveOgImage({
          account,
          ogImage,
          snapshots,
          assets,
          origin: ORIGIN,
          path: missingPath,
          method: "GET",
          production: true,
          cache: null,
          yardMemory: createYardSnapshots(),
          siteMemory: createSitePages(),
        }),
      );

      expect(res.status).toBe(404);
    }

    expect(dbCalls).toBe(1);
    expect(renderCalls).toBe(0);
  });

  test("renders real bounty, yard, make, and model PNGs, caches in production, and skips cache on previews", async () => {
    let renderCalls = 0;

    const ogImage: OgImageRenderer = {
      renderCard: (card) =>
        Effect.promise(async () => {
          renderCalls += 1;

          return renderOgCardToPng(card);
        }),
    };

    const account = {
      readPublicBountyOg: (id: string) =>
        Effect.succeed({
          ok: true as const,
          bounty: id === BOUNTY_ID ? SAMPLE_BOUNTY : null,
        }),
    };

    const snapshots = makeSnapshotFixture();
    const assets = makeAssets();
    const { cache, entries } = makeMemoryEdgeCache();

    const cases = [
      {
        path: bountyOgImagePath(BOUNTY_ID, SAMPLE_BOUNTY) ?? "",
        expectedCache: "public, max-age=3600, s-maxage=3600",
      },
      {
        path: yardOgImagePath("texas", "pick-n-pull-austin") ?? "",
        expectedCache: "public, max-age=86400, s-maxage=604800",
      },
      {
        path: carMakeOgImagePath("ford") ?? "",
        expectedCache: "public, max-age=86400, s-maxage=604800",
      },
      {
        path: carModelOgImagePath("ford", "f-150") ?? "",
        expectedCache: "public, max-age=86400, s-maxage=604800",
      },
    ];

    for (const item of cases) {
      const res = await Effect.runPromise(
        serveOgImage({
          account,
          ogImage,
          snapshots,
          assets,
          origin: ORIGIN,
          path: item.path,
          method: "GET",
          production: true,
          cache,
          yardMemory: createYardSnapshots(),
          siteMemory: createSitePages(),
        }),
      );

      const web = HttpServerResponse.toWeb(res);
      expect(web.status).toBe(200);
      expect(web.headers.get("content-type")).toBe("image/png");
      expect(web.headers.get("cache-control")).toBe(item.expectedCache);

      const bytes = new Uint8Array(await web.arrayBuffer());
      expect(Array.from(bytes.subarray(0, 8))).toEqual([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
    }

    expect(renderCalls).toBe(4);
    expect(entries.size).toBe(4);

    // Second production request hits edge cache with zero additional renders.
    const cachedHead = await Effect.runPromise(
      serveOgImage({
        account,
        ogImage,
        snapshots,
        assets,
        origin: ORIGIN,
        path: carMakeOgImagePath("ford") ?? "",
        method: "HEAD",
        production: true,
        cache,
        yardMemory: createYardSnapshots(),
        siteMemory: createSitePages(),
      }),
    );

    const cachedWeb = HttpServerResponse.toWeb(cachedHead);
    expect(cachedWeb.status).toBe(200);
    expect((await cachedWeb.arrayBuffer()).byteLength).toBe(0);
    expect(renderCalls).toBe(4);

    // Preview mode bypasses edge cache and sets private, no-store.
    const previewRes = await Effect.runPromise(
      serveOgImage({
        account,
        ogImage,
        snapshots,
        assets,
        origin: ORIGIN,
        path: carMakeOgImagePath("ford") ?? "",
        method: "GET",
        production: false,
        cache,
        yardMemory: createYardSnapshots(),
        siteMemory: createSitePages(),
      }),
    );

    expect(previewRes.status).toBe(200);
    expect(previewRes.headers["cache-control"]).toBe("private, no-store");
    expect(renderCalls).toBe(5);
  });

  test("falls back to shared social-card.png uncached when renderer fails for a confirmed entity", async () => {
    const failingRenderer: OgImageRenderer = {
      renderCard: () =>
        Effect.fail(new RpcCallError({ method: "renderCard", cause: "Renderer unavailable" })),
    };

    const res = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: null }),
        },
        ogImage: failingRenderer,
        snapshots: makeSnapshotFixture(),
        assets: makeAssets(),
        origin: ORIGIN,
        path: carMakeOgImagePath("ford") ?? "",
        method: "GET",
        production: true,
        cache: null,
        yardMemory: createYardSnapshots(),
        siteMemory: createSitePages(),
      }),
    );

    const web = HttpServerResponse.toWeb(res);
    expect(web.status).toBe(200);
    expect(web.headers.get("content-type")).toBe("image/png");
    expect(web.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await web.arrayBuffer())).toEqual(sharedSocialCardBytes);
  });

  test("redirects stale bounty tokens to current canonical path without rendering or caching", async () => {
    let renderCalls = 0;
    const { cache, entries } = makeMemoryEdgeCache();

    const ogImage: OgImageRenderer = {
      renderCard: (card) =>
        Effect.promise(async () => {
          renderCalls += 1;

          return renderOgCardToPng(card);
        }),
    };

    const stalePath = `/og/v1/bounty/${BOUNTY_ID}/000000000000.png`;
    const canonicalPath = bountyOgImagePath(BOUNTY_ID, SAMPLE_BOUNTY) ?? "";

    const res = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: SAMPLE_BOUNTY }),
        },
        ogImage,
        snapshots: makeSnapshotFixture(),
        assets: makeAssets(),
        origin: ORIGIN,
        path: stalePath,
        method: "GET",
        production: true,
        cache,
        yardMemory: createYardSnapshots(),
        siteMemory: createSitePages(),
      }),
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(canonicalPath);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(renderCalls).toBe(0);
    expect(entries.size).toBe(0);
  });

  test("falls back uncached on unsupported non-Latin glyphs, missing car art, or temporary lookup failures", async () => {
    let renderCalls = 0;
    const { cache, entries } = makeMemoryEdgeCache();

    const ogImage: OgImageRenderer = {
      renderCard: (card) =>
        Effect.promise(async () => {
          renderCalls += 1;

          return renderOgCardToPng(card);
        }),
    };

    const cjkBounty: PublicBountyOg = {
      ...SAMPLE_BOUNTY,
      partName: "東京ヘッドライト",
    };

    // 1. Unsupported glyphs fall back to shared social card uncached without invoking resvg.
    const cjkRes = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: cjkBounty }),
        },
        ogImage,
        snapshots: makeSnapshotFixture(),
        assets: makeAssets(),
        origin: ORIGIN,
        path: bountyOgImagePath(BOUNTY_ID, cjkBounty) ?? "",
        method: "GET",
        production: true,
        cache,
        yardMemory: createYardSnapshots(),
        siteMemory: createSitePages(),
      }),
    );

    const cjkWeb = HttpServerResponse.toWeb(cjkRes);
    expect(cjkWeb.status).toBe(200);
    expect(cjkWeb.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await cjkWeb.arrayBuffer())).toEqual(sharedSocialCardBytes);

    // 2. Missing car drawing assets fall back uncached instead of caching an empty yard.
    const missingArtRes = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: null }),
        },
        ogImage,
        snapshots: makeSnapshotFixture(),
        assets: makeAssets({ includeDrawings: false }),
        origin: ORIGIN,
        path: carMakeOgImagePath("ford") ?? "",
        method: "GET",
        production: true,
        cache,
        yardMemory: createYardSnapshots(),
        siteMemory: createSitePages(),
        artCache: new Map(),
      }),
    );

    const missingArtWeb = HttpServerResponse.toWeb(missingArtRes);
    expect(missingArtWeb.status).toBe(200);
    expect(missingArtWeb.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await missingArtWeb.arrayBuffer())).toEqual(sharedSocialCardBytes);

    // 3. Temporary DB lookup 503 falls back uncached instead of returning an empty 503.
    const dbDownRes = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: false as const, status: 503 as const }),
        },
        ogImage,
        snapshots: makeSnapshotFixture(),
        assets: makeAssets(),
        origin: ORIGIN,
        path: bountyOgImagePath(BOUNTY_ID, SAMPLE_BOUNTY) ?? "",
        method: "GET",
        production: true,
        cache,
        yardMemory: createYardSnapshots(),
        siteMemory: createSitePages(),
      }),
    );

    const dbDownWeb = HttpServerResponse.toWeb(dbDownRes);
    expect(dbDownWeb.status).toBe(200);
    expect(dbDownWeb.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await dbDownWeb.arrayBuffer())).toEqual(sharedSocialCardBytes);

    expect(renderCalls).toBe(0);
    expect(entries.size).toBe(0);
  });

  test("renders bounty route with model car drawing, drops tile for long text, and keeps text-only layout when no drawing or art exists", async () => {
    const renderedCards: OgCard[] = [];

    const ogImage: OgImageRenderer = {
      renderCard: (card) =>
        Effect.promise(async () => {
          renderedCards.push(card);

          return renderOgCardToPng(card);
        }),
    };

    const assets = makeAssets();
    const snapshots = makeSnapshotFixture();

    const f150ModelCard = await Effect.runPromise(
      buildModelOgCard(
        {
          make: { name: "Ford", slug: "ford" },
          model: {
            name: "F-150",
            slug: "f-150",
            title: "Ford F-150",
            count: 180,
            minYear: 2004,
            maxYear: 2008,
            indexable: true,
          },
          yards: [],
          arrivals: [],
          siblings: [],
          bodyTypes: { sample: "pickup" },
        },
        assets,
        ORIGIN,
        new Map(),
      ),
    );

    if (!f150ModelCard) throw new Error("Expected f150ModelCard");

    // 1. Known car (Ford F-150) includes the exact same car drawing markup on the right side.
    const f150Res = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: SAMPLE_BOUNTY }),
        },
        ogImage,
        snapshots,
        assets,
        origin: ORIGIN,
        path: bountyOgImagePath(BOUNTY_ID, SAMPLE_BOUNTY) ?? "",
        method: "GET",
        production: true,
        cache: null,
        artCache: new Map(),
      }),
    );

    const f150Web = HttpServerResponse.toWeb(f150Res);
    expect(f150Web.status).toBe(200);
    expect(f150Web.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await f150Web.arrayBuffer())).not.toEqual(sharedSocialCardBytes);

    const f150Card = renderedCards[0];
    expect(f150Card?.kind).toBe("bounty");

    if (!f150Card || f150Card.kind !== "bounty") throw new Error("Expected bounty card");

    expect(f150Card.tile?.carMarkup).toBe(f150ModelCard.tile.carMarkup);
    expect(buildOgSvg(f150Card)).toContain('id="og-tile-clip-0"');
    expect(buildOgSvg(f150Card)).toContain('x="716" y="162" width="420" height="256"');

    // 2. Very long part name drops the drawing cleanly so text stays readable.
    const longBounty: PublicBountyOg = {
      ...SAMPLE_BOUNTY,
      partName:
        "OEM Complete Rear Differential Axle Assembly with 3.73 Limited Slip Carrier, Disc Brake Calipers, and ABS Wheel Speed Sensors",
      yearMin: 2003,
      yearMax: 2009,
      make: "Chevrolet",
      model: "Silverado 2500",
      bountyCents: 37500,
      destinationCity: "Rancho Cucamonga",
      destinationState: "CA",
    };

    const longRes = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: longBounty }),
        },
        ogImage,
        snapshots,
        assets,
        origin: ORIGIN,
        path: bountyOgImagePath(BOUNTY_ID, longBounty) ?? "",
        method: "GET",
        production: true,
        cache: null,
        artCache: new Map(),
      }),
    );

    const longWeb = HttpServerResponse.toWeb(longRes);
    expect(longWeb.status).toBe(200);
    expect(longWeb.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await longWeb.arrayBuffer())).not.toEqual(sharedSocialCardBytes);

    const longCard = renderedCards[1];

    if (!longCard || longCard.kind !== "bounty") throw new Error("Expected long bounty card");

    const longSvg = buildOgSvg(longCard);
    expect(longSvg).not.toContain('id="og-tile-clip-0"');
    expect(longSvg).toMatch(/Rancho [A-Za-z ]+\.\.\., CA/u);

    // 3. Car with no drawing keeps full-width text-only layout (200 image/png, not fallback card).
    const noDrawingBounty: PublicBountyOg = {
      ...SAMPLE_BOUNTY,
      make: "Toyota",
      model: "Tacoma",
    };

    const noDrawingRes = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: noDrawingBounty }),
        },
        ogImage,
        snapshots,
        assets,
        origin: ORIGIN,
        path: bountyOgImagePath(BOUNTY_ID, noDrawingBounty) ?? "",
        method: "GET",
        production: true,
        cache: null,
        artCache: new Map(),
      }),
    );

    const noDrawingWeb = HttpServerResponse.toWeb(noDrawingRes);
    expect(noDrawingWeb.status).toBe(200);
    expect(noDrawingWeb.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await noDrawingWeb.arrayBuffer())).not.toEqual(sharedSocialCardBytes);

    const noDrawingCard = renderedCards[2];

    if (!noDrawingCard || noDrawingCard.kind !== "bounty") {
      throw new Error("Expected no-drawing bounty card");
    }

    expect(noDrawingCard.tile).toBeUndefined();
    expect(buildOgSvg(noDrawingCard)).not.toContain('id="og-tile-clip-0"');

    // 4. Missing drawing assets still render the text-only bounty card (NOT social-card-v2.png).
    const missingArtRes = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: SAMPLE_BOUNTY }),
        },
        ogImage,
        snapshots,
        assets: makeAssets({ includeDrawings: false }),
        origin: ORIGIN,
        path: bountyOgImagePath(BOUNTY_ID, SAMPLE_BOUNTY) ?? "",
        method: "GET",
        production: true,
        cache: null,
        artCache: new Map(),
      }),
    );

    const missingArtWeb = HttpServerResponse.toWeb(missingArtRes);
    expect(missingArtWeb.status).toBe(200);
    expect(missingArtWeb.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await missingArtWeb.arrayBuffer())).not.toEqual(sharedSocialCardBytes);

    const missingArtCard = renderedCards[3];

    if (!missingArtCard || missingArtCard.kind !== "bounty") {
      throw new Error("Expected missing-art bounty card");
    }

    expect(missingArtCard.tile).toBeUndefined();
    expect(buildOgSvg(missingArtCard)).not.toContain('id="og-tile-clip-0"');

    // 5. Missing make drawing file (while base.json IS present) stays text-only with no generic body fallback.
    const missingFordOnlyAssets = {
      fetch: async (request: Request) => {
        if (new URL(request.url).pathname === "/build-data/drawings/ford.json") {
          return new Response(null, { status: 404 });
        }

        return assets.fetch(request);
      },
    };

    const missingFordRes = await Effect.runPromise(
      serveOgImage({
        account: {
          readPublicBountyOg: () => Effect.succeed({ ok: true as const, bounty: SAMPLE_BOUNTY }),
        },
        ogImage,
        snapshots,
        assets: missingFordOnlyAssets,
        origin: ORIGIN,
        path: bountyOgImagePath(BOUNTY_ID, SAMPLE_BOUNTY) ?? "",
        method: "GET",
        production: true,
        cache: null,
        artCache: new Map(),
      }),
    );

    const missingFordWeb = HttpServerResponse.toWeb(missingFordRes);
    expect(missingFordWeb.status).toBe(200);
    expect(missingFordWeb.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await missingFordWeb.arrayBuffer())).not.toEqual(sharedSocialCardBytes);

    const missingFordCard = renderedCards[4];

    if (!missingFordCard || missingFordCard.kind !== "bounty") {
      throw new Error("Expected missing-make-file bounty card");
    }

    expect(missingFordCard.tile).toBeUndefined();
    expect(buildOgSvg(missingFordCard)).not.toContain('id="og-tile-clip-0"');
    expect(buildOgSvg(missingFordCard)).not.toContain('class="si-tire"');
  });
});
