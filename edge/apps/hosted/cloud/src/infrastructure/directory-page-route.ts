import {
  renderDirectoryHubPage,
  renderDirectoryRegionPage,
} from "@junkyard-index/marketing/directory-document";
import { Slug } from "@junkyard-index/inventory/slug";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import {
  parseDirectoryBuildMeta,
  readDirectoryHubSnapshot,
  readDirectoryStateSnapshot,
  type DirectoryBuildMeta,
  type DirectoryReadBucket,
} from "../directory-pages/store.ts";
import {
  readCachedDirectoryDocument,
  readLastGoodDirectoryDocument,
  writeCachedDirectoryDocument,
  type DirectoryEdgeCache,
} from "./directory-document-cache.ts";
import { fetchSiteAsset } from "./make-page-route.ts";
import type { readStage } from "./marketing-ingress.ts";

export type { DirectoryEdgeCache } from "./directory-document-cache.ts";

export type { DirectoryReadBucket } from "../directory-pages/store.ts";

const DIRECTORY_SHELL_PATH = "/build-data/directory-shell/index.html";
const DIRECTORY_BUILD_META_PATH = "/build-data/directory-build-meta.json";

type DirectoryTarget =
  | {
      readonly kind: "hub";
      readonly canonical: "/junkyards";
      readonly assetPath: "/junkyards/index.html";
    }
  | {
      readonly kind: "state";
      readonly slug: string;
      readonly canonical: string;
      readonly assetPath: string;
    };

function parseDirectoryTarget(path: string): DirectoryTarget | null {
  if (path === "/junkyards") {
    return { kind: "hub", canonical: "/junkyards", assetPath: "/junkyards/index.html" };
  }

  const match = /^\/junkyards\/([^/]+)$/u.exec(path);

  if (!match?.[1]) return null;

  const slug = Slug.decodeUnreserved(match[1]);

  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) return null;

  return {
    kind: "state",
    slug,
    canonical: `/junkyards/${slug}`,
    assetPath: `/junkyards/${slug}/index.html`,
  };
}

function readAssetText(
  assets: { fetch(request: Request): Promise<Response> },
  url: URL,
  assetPath: string,
): Effect.Effect<string | null> {
  return Effect.gen(function* () {
    const response = yield* fetchSiteAsset(assets, url, assetPath, "GET");

    if (response.status !== 200) {
      yield* Effect.promise(
        () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );

      return null;
    }

    return yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => null,
    });
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

function readBuildMeta(
  assets: { fetch(request: Request): Promise<Response> },
  url: URL,
): Effect.Effect<DirectoryBuildMeta | null> {
  return readAssetText(assets, url, DIRECTORY_BUILD_META_PATH).pipe(
    Effect.map((text) => (text === null ? null : parseDirectoryBuildMeta(text))),
  );
}

function htmlResponse(html: string, method: string): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.html(method === "HEAD" ? "" : html);
}

export const serveDirectoryPage = Effect.fnUntraced(function* (params: {
  readonly stage: ReturnType<typeof readStage>;
  readonly path: string;
  readonly method: string;
  readonly url: URL;
  readonly assets: { fetch(request: Request): Promise<Response> };
  readonly archive: DirectoryReadBucket;
  readonly cache?: DirectoryEdgeCache | null;
}) {
  const target = parseDirectoryTarget(params.path);

  if (!target) return null;

  const fallbackToAssets = () =>
    fetchSiteAsset(params.assets, params.url, target.assetPath, params.method).pipe(
      Effect.map((response) =>
        response.status === 404 ? null : HttpServerResponse.fromWeb(response),
      ),
      Effect.catch(() => Effect.succeed(null)),
    );

  if (params.stage !== "production" || (params.method !== "GET" && params.method !== "HEAD")) {
    return yield* fallbackToAssets();
  }

  const buildMeta = yield* readBuildMeta(params.assets, params.url);

  if (!buildMeta) {
    return yield* fallbackToAssets();
  }

  const cachedHtml = yield* readCachedDirectoryDocument(
    buildMeta.generatedAt,
    target.canonical,
    params.cache,
  );

  if (cachedHtml !== null) {
    return htmlResponse(cachedHtml, params.method);
  }

  const r2Result =
    target.kind === "hub"
      ? yield* readDirectoryHubSnapshot(params.archive)
      : yield* readDirectoryStateSnapshot(params.archive, target.slug);

  if (r2Result.status === "error") {
    const lastGood = yield* readLastGoodDirectoryDocument(
      buildMeta.generatedAt,
      target.canonical,
      params.cache,
    );

    if (lastGood !== null) {
      return htmlResponse(lastGood, params.method);
    }

    return yield* fallbackToAssets();
  }

  if (r2Result.status !== "found") {
    return yield* fallbackToAssets();
  }

  // Newer-wins rule: never regress to an R2 snapshot older than or equal to the deploy bundle.
  if (r2Result.snapshot.generatedAt <= buildMeta.generatedAt) {
    return yield* fallbackToAssets();
  }

  const shell = yield* readAssetText(params.assets, params.url, DIRECTORY_SHELL_PATH);

  if (shell === null) {
    return yield* fallbackToAssets();
  }

  const rendered =
    target.kind === "hub" && "pages" in r2Result.snapshot
      ? renderDirectoryHubPage(shell, {
          pages: r2Result.snapshot.pages,
          chains: r2Result.snapshot.chains,
        })
      : target.kind === "state" && "region" in r2Result.snapshot
        ? renderDirectoryRegionPage(shell, r2Result.snapshot.region)
        : null;

  if (rendered === null) {
    return yield* fallbackToAssets();
  }

  yield* writeCachedDirectoryDocument(
    buildMeta.generatedAt,
    target.canonical,
    rendered,
    params.cache,
  );

  return htmlResponse(rendered, params.method);
});
