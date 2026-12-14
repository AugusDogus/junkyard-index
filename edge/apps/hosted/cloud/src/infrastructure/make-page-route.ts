import { MakeRoutes, resolveMake } from "@junkyard-index/inventory/make-route";
import { Slug } from "@junkyard-index/inventory/slug";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";

export class SiteAssetUnavailable extends Schema.TaggedError<SiteAssetUnavailable>()(
  "SiteAssetUnavailable",
  {},
) {}

const ASSET_RETRY_DELAYS_MS = [150, 350] as const;

export const fetchSiteAsset = (
  assets: { fetch(request: Request): Promise<Response> },
  origin: URL,
  path: string,
  method: string,
) =>
  Effect.gen(function* () {
    const retryable = method === "GET" || method === "HEAD";
    const target = new URL(path, origin);

    for (let attempt = 0; ; attempt += 1) {
      const response = yield* Effect.tryPromise({
        try: () => assets.fetch(new Request(target, { method, redirect: "manual" })),
        catch: () => new SiteAssetUnavailable(),
      });

      const delayMs = ASSET_RETRY_DELAYS_MS[attempt];

      if (!retryable || response.status < 500 || delayMs === undefined) return response;

      yield* Effect.promise(
        () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
      yield* Effect.sleep(delayMs);
    }
  });

export const serveMakePage = Effect.fnUntraced(function* (
  assets: { fetch(request: Request): Promise<Response> },
  url: URL,
  requested: string,
  method: string,
) {
  const slug = Slug.decodeUnreserved(requested);

  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) {
    const page = yield* fetchSiteAsset(assets, url, "/cars/" + slug + "/index.html", method);

    if (page.status !== 404) return HttpServerResponse.fromWeb(page);
  }

  const index = yield* fetchSiteAsset(assets, url, "/build-data/make-routes.json", "GET");

  if (index.status !== 200) return yield* new SiteAssetUnavailable();

  const body = yield* Effect.tryPromise({
    try: () => index.text(),
    catch: () => new SiteAssetUnavailable(),
  });

  const route = resolveMake(
    yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MakeRoutes))(body),
    slug,
  );

  if (!route) return null;

  if (route.kind === "retired")
    return HttpServerResponse.empty({ status: 308, headers: { location: route.destination } });
  const canonical = "/cars/" + route.slug;

  if (slug === route.slug) return yield* new SiteAssetUnavailable();

  const meta = yield* fetchSiteAsset(
    assets,
    url,
    "/build-data/make-redirect/" + route.slug + "/index.html",
    method,
  );

  if (meta.status !== 200) return yield* new SiteAssetUnavailable();

  return HttpServerResponse.fromWeb(meta).pipe(
    HttpServerResponse.setStatus(308),
    HttpServerResponse.setHeader("location", canonical),
  );
});
