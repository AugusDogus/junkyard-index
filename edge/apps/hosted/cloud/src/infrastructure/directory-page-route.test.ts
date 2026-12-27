import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import type { ChainPages } from "@junkyard-index/inventory/chain-directory";
import type { RegionPages } from "@junkyard-index/inventory/region-directory";
import {
  DIRECTORY_HUB_KEY,
  directoryStateKey,
  type DirectoryHubSnapshot,
  type DirectoryStateSnapshot,
} from "../directory-pages/store.ts";
import {
  serveDirectoryPage,
  type DirectoryEdgeCache,
  type DirectoryReadBucket,
} from "./directory-page-route.ts";

const BUILD_TS = Date.UTC(2027, 0, 15, 12, 0, 0);
const NEWER_R2_TS = BUILD_TS + 60 * 60 * 1000;
const OLDER_R2_TS = BUILD_TS - 60 * 60 * 1000;

const SHELL_HTML = `<!doctype html><html lang="en"><head><title>DIRECTORY_DOCUMENT_TITLE | Junkyard Index</title><meta name="description" content="DIRECTORY_DOCUMENT_DESCRIPTION"><link rel="canonical" href="https://junkyardindex.com/DIRECTORY_CANONICAL_PATH"><meta property="og:url" content="https://junkyardindex.com/DIRECTORY_CANONICAL_PATH"><meta property="og:title" content="DIRECTORY_DOCUMENT_TITLE"></head><body><nav><a href="/junkyards" aria-current="true">Junkyards</a></nav><a data-sign-in="" href="/auth/sign-in?returnTo=%2FDIRECTORY_CANONICAL_PATH">Sign in</a><main><div data-directory-content></div></main></body></html>`;

const STATIC_TX_HTML = "<!doctype html><html><body>STATIC_BUILD_TEXAS</body></html>";
const STATIC_HUB_HTML = "<!doctype html><html><body>STATIC_BUILD_HUB</body></html>";

const TX_YARD = {
  name: "Fresh R2 Texas Yard",
  href: "/junkyards/texas/fresh-r2-texas-yard",
  city: "Belton",
  state: "TX",
  region: { name: "Texas", country: "US" as const },
  count: 777,
  service: "Self-service",
  checkedLabel: null,
};

const TX_REGION: (typeof RegionPages.Type)["regions"][number] = {
  name: "Texas",
  slug: "texas",
  latest: NEWER_R2_TS,
  current: 1,
  stale: null,
  weekly: 99,
  yards: [TX_YARD],
};

const HUB_PAGES: typeof RegionPages.Type = {
  latest: NEWER_R2_TS,
  current: 1,
  stale: null,
  regions: [TX_REGION],
};

const HUB_CHAINS: typeof ChainPages.Type = [
  {
    name: "Fresh R2 Chain",
    slug: "fresh-r2-chain",
    latest: NEWER_R2_TS,
    current: 1,
    stale: null,
    yards: [TX_YARD],
  },
];

function makeStateSnapshot(generatedAt: number): DirectoryStateSnapshot {
  return {
    version: 1,
    generatedAt,
    contentHash: "a".repeat(64),
    region: TX_REGION,
  };
}

function makeHubSnapshot(generatedAt: number): DirectoryHubSnapshot {
  return {
    version: 1,
    generatedAt,
    contentHash: "b".repeat(64),
    pages: HUB_PAGES,
    chains: HUB_CHAINS,
  };
}

function memoryAssets(overrides: Record<string, string> = {}) {
  const files = new Map<string, string>([
    ["/build-data/directory-shell/index.html", SHELL_HTML],
    [
      "/build-data/directory-build-meta.json",
      JSON.stringify({ version: 1, generatedAt: BUILD_TS, latest: BUILD_TS }),
    ],
    ["/junkyards/index.html", STATIC_HUB_HTML],
    ["/junkyards/texas/index.html", STATIC_TX_HTML],
    ...Object.entries(overrides),
  ]);

  return {
    fetch(request: Request) {
      const path = new URL(request.url).pathname;
      const body = files.get(path);

      if (body === undefined) {
        return Promise.resolve(new Response(null, { status: 404 }));
      }

      return Promise.resolve(
        new Response(request.method === "HEAD" ? null : body, {
          status: 200,
          headers: {
            "content-type": path.endsWith(".json")
              ? "application/json"
              : "text/html; charset=utf-8",
          },
        }),
      );
    },
  };
}

function memoryCache(): DirectoryEdgeCache & { readonly entries: Map<string, Response> } {
  const entries = new Map<string, Response>();

  return {
    entries,
    async match(request: Request) {
      const hit = entries.get(request.url);

      return hit ? hit.clone() : undefined;
    },
    async put(request: Request, response: Response) {
      entries.set(request.url, response.clone());
    },
  };
}

function memoryReadBucket(initial: Record<string, string>, failOnKey?: string) {
  const objects = new Map(Object.entries(initial));
  let reads = 0;

  const bucket: DirectoryReadBucket = {
    get: (key) =>
      Effect.suspend(() => {
        reads += 1;

        if (failOnKey === key) return Effect.fail(new Error("R2 unavailable"));

        const body = objects.get(key);

        return Effect.succeed(body === undefined ? null : { text: () => Effect.succeed(body) });
      }),
  };

  return { bucket, reads: () => reads };
}

async function requireResponse(
  response: HttpServerResponse.HttpServerResponse | null,
): Promise<HttpServerResponse.HttpServerResponse> {
  if (response === null) throw new Error("Expected an HTTP response");

  return response;
}

async function bodyText(response: HttpServerResponse.HttpServerResponse): Promise<string> {
  return HttpServerResponse.toWeb(response).text();
}

describe("serveDirectoryPage", () => {
  test("serves newer R2 state snapshot stamped into Astro shell, caches 5m + 3d last-good, and serves cache hits without reading R2", async () => {
    const assets = memoryAssets();
    const cache = memoryCache();

    const r2 = memoryReadBucket({
      [directoryStateKey("texas")]: JSON.stringify(makeStateSnapshot(NEWER_R2_TS)),
    });

    const url = new URL("https://junkyardindex.com/junkyards/texas");

    const first = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards/texas",
          method: "GET",
          url,
          assets,
          archive: r2.bucket,
          cache,
        }),
      ),
    );

    expect(first.status).toBe(200);
    const html = await bodyText(first);
    expect(html).toContain("Fresh R2 Texas Yard");
    expect(html).toContain("777");
    expect(html).toContain('href="https://junkyardindex.com/junkyards/texas"');
    expect(r2.reads()).toBe(1);

    // Verify both 5m fresh cache and 3d last-good cache entries exist.
    const cacheControls = [...cache.entries.values()].map((r) => r.headers.get("cache-control"));
    expect(cacheControls).toContain("public, max-age=300");
    expect(cacheControls).toContain("public, max-age=259200");

    // Second request hits 5m cache without touching R2!
    const second = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards/texas",
          method: "GET",
          url,
          assets,
          archive: r2.bucket,
          cache,
        }),
      ),
    );

    expect(second.status).toBe(200);
    expect(await bodyText(second)).toBe(html);
    expect(r2.reads()).toBe(1);

    // HEAD returns 200 text/html with empty body.
    const head = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards/texas",
          method: "HEAD",
          url,
          assets,
          archive: r2.bucket,
          cache,
        }),
      ),
    );

    expect(head.status).toBe(200);
    expect(await bodyText(head)).toBe("");
  });

  test("serves newer R2 /junkyards hub snapshot with aria-current=page", async () => {
    const assets = memoryAssets();
    const cache = memoryCache();

    const r2 = memoryReadBucket({
      [DIRECTORY_HUB_KEY]: JSON.stringify(makeHubSnapshot(NEWER_R2_TS)),
    });

    const response = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards",
          method: "GET",
          url: new URL("https://junkyardindex.com/junkyards"),
          assets,
          archive: r2.bucket,
          cache,
        }),
      ),
    );

    expect(response.status).toBe(200);
    const html = await bodyText(response);
    expect(html).toContain("Fresh R2 Texas Yard");
    expect(html).toContain("Fresh R2 Chain");
    expect(html).toContain('href="/junkyards" aria-current="page"');
  });

  test("newer-wins rule: when R2 timestamp is older than or equal to deploy build timestamp, serves deploy-time ASSETS instead of regressing", async () => {
    const assets = memoryAssets();
    const url = new URL("https://junkyardindex.com/junkyards/texas");

    for (const staleTs of [OLDER_R2_TS, BUILD_TS]) {
      const cache = memoryCache();

      const r2 = memoryReadBucket({
        [directoryStateKey("texas")]: JSON.stringify(makeStateSnapshot(staleTs)),
      });

      const response = await requireResponse(
        await Effect.runPromise(
          serveDirectoryPage({
            stage: "production",
            path: "/junkyards/texas",
            method: "GET",
            url,
            assets,
            archive: r2.bucket,
            cache,
          }),
        ),
      );

      expect(response.status).toBe(200);
      expect(await bodyText(response)).toBe(STATIC_TX_HTML);
    }
  });

  test("falls back transparently to deploy-time ASSETS on R2 miss, corrupt JSON, or R2 error, and uses 3d last-good cache when available", async () => {
    const assets = memoryAssets();
    const url = new URL("https://junkyardindex.com/junkyards/texas");

    // 1. R2 miss -> deploy ASSETS
    const missRes = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards/texas",
          method: "GET",
          url,
          assets,
          archive: memoryReadBucket({}).bucket,
          cache: memoryCache(),
        }),
      ),
    );

    expect(await bodyText(missRes)).toBe(STATIC_TX_HTML);

    // 2. Corrupt R2 JSON -> deploy ASSETS
    const corruptRes = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards/texas",
          method: "GET",
          url,
          assets,
          archive: memoryReadBucket({ [directoryStateKey("texas")]: "{not-json" }).bucket,
          cache: memoryCache(),
        }),
      ),
    );

    expect(await bodyText(corruptRes)).toBe(STATIC_TX_HTML);

    // 3. R2 error with cold cache -> deploy ASSETS
    const errColdRes = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards/texas",
          method: "GET",
          url,
          assets,
          archive: memoryReadBucket({}, directoryStateKey("texas")).bucket,
          cache: memoryCache(),
        }),
      ),
    );

    expect(await bodyText(errColdRes)).toBe(STATIC_TX_HTML);

    // 4. R2 error after fresh 5m entry expired -> serves 3d last-good cached HTML!
    const warmCache = memoryCache();

    const goodR2 = memoryReadBucket({
      [directoryStateKey("texas")]: JSON.stringify(makeStateSnapshot(NEWER_R2_TS)),
    });

    await Effect.runPromise(
      serveDirectoryPage({
        stage: "production",
        path: "/junkyards/texas",
        method: "GET",
        url,
        assets,
        archive: goodR2.bucket,
        cache: warmCache,
      }),
    );

    // Evict fresh 5m entry, leaving only 3d last-good entry.
    for (const [key, res] of warmCache.entries) {
      if (res.headers.get("cache-control") === "public, max-age=300") warmCache.entries.delete(key);
    }

    const errWarmRes = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "production",
          path: "/junkyards/texas",
          method: "GET",
          url,
          assets,
          archive: memoryReadBucket({}, directoryStateKey("texas")).bucket,
          cache: warmCache,
        }),
      ),
    );

    expect(errWarmRes.status).toBe(200);
    expect(await bodyText(errWarmRes)).toContain("Fresh R2 Texas Yard");
  });

  test("returns null for unknown state slug when both R2 and ASSETS miss, and skips R2 outside production", async () => {
    const assets = memoryAssets();

    const unknown = await Effect.runPromise(
      serveDirectoryPage({
        stage: "production",
        path: "/junkyards/not-a-state",
        method: "GET",
        url: new URL("https://junkyardindex.com/junkyards/not-a-state"),
        assets,
        archive: memoryReadBucket({}).bucket,
        cache: memoryCache(),
      }),
    );

    expect(unknown).toBeNull();

    const r2 = memoryReadBucket({
      [directoryStateKey("texas")]: JSON.stringify(makeStateSnapshot(NEWER_R2_TS)),
    });

    const preview = await requireResponse(
      await Effect.runPromise(
        serveDirectoryPage({
          stage: "verification",
          path: "/junkyards/texas",
          method: "GET",
          url: new URL("https://preview.workers.dev/junkyards/texas"),
          assets,
          archive: r2.bucket,
          cache: memoryCache(),
        }),
      ),
    );

    expect(preview.status).toBe(200);
    expect(await bodyText(preview)).toBe(STATIC_TX_HTML);
    expect(r2.reads()).toBe(0);
  });
});
