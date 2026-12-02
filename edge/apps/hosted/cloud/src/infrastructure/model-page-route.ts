import { ModelRoutes, resolveModel } from "@junkyard-index/inventory/model-route";
import { Slug } from "@junkyard-index/inventory/slug";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";

import { SiteAssetUnavailable, fetchSiteAsset } from "./make-page-route.ts";

export const serveModelPage = Effect.fnUntraced(function* (
  assets: { fetch(request: Request): Promise<Response> },
  url: URL,
  rawMake: string,
  rawModel: string,
  method: string,
) {
  const make = Slug.decodeUnreserved(rawMake);
  const model = Slug.decodeUnreserved(rawModel);
  const path = "/cars/" + make + "/" + model;

  if (/^\/cars\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(path)) {
    const asset = yield* fetchSiteAsset(assets, url, path + "/index.html", method);

    if (asset.status !== 404) return HttpServerResponse.fromWeb(asset);
  }

  const index = yield* fetchSiteAsset(assets, url, "/build-data/model-routes.json", "GET");

  if (index.status !== 200) return yield* new SiteAssetUnavailable();

  const body = yield* Effect.tryPromise({
    try: () => index.text(),
    catch: () => new SiteAssetUnavailable(),
  });

  const routes = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ModelRoutes))(body);
  const match = resolveModel(routes, make, model);

  if (!match) return null;

  if (match.kind === "retired")
    return HttpServerResponse.empty({ status: 308, headers: { location: match.href } });

  if (match.href === path) return yield* new SiteAssetUnavailable();

  const meta = yield* fetchSiteAsset(
    assets,
    url,
    "/build-data/model-redirect" + match.href.slice("/cars".length) + "/index.html",
    method,
  );

  if (meta.status !== 200) return yield* new SiteAssetUnavailable();

  return HttpServerResponse.fromWeb(meta).pipe(
    HttpServerResponse.setStatus(308),
    HttpServerResponse.setHeader("location", match.href),
  );
});
