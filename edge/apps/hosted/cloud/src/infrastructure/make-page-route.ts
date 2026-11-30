import { MakeRoutes, resolveMake } from "@junkyard-index/inventory/make-route";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";

class MakeAssetUnavailable extends Schema.TaggedError<MakeAssetUnavailable>()(
  "MakeAssetUnavailable",
  {},
) {}

const makeAsset = (
  assets: { fetch(request: Request): Promise<Response> },
  origin: URL,
  path: string,
  method: string,
) =>
  Effect.tryPromise({
    try: () => assets.fetch(new Request(new URL(path, origin), { method, redirect: "manual" })),
    catch: () => new MakeAssetUnavailable(),
  });

export const serveMakePage = Effect.fnUntraced(function* (
  assets: { fetch(request: Request): Promise<Response> },
  url: URL,
  requested: string,
  method: string,
) {
  // Vercel normalizes percent-encoded unreserved characters before lookup.
  const slug = requested.replace(/%([0-9a-f]{2})/giu, (escape, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));

    return /^[a-z0-9._~-]$/iu.test(character) ? character : escape;
  });

  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) {
    const page = yield* makeAsset(assets, url, "/cars/" + slug + "/index.html", method);

    if (page.status !== 404) return HttpServerResponse.fromWeb(page);
  }

  const index = yield* makeAsset(assets, url, "/build-data/make-routes.json", "GET");

  if (index.status !== 200) return yield* new MakeAssetUnavailable();

  const body = yield* Effect.tryPromise({
    try: () => index.text(),
    catch: () => new MakeAssetUnavailable(),
  });

  const route = resolveMake(
    yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MakeRoutes))(body),
    slug,
  );

  if (!route) return null;

  if (route.kind === "retired")
    return HttpServerResponse.empty({ status: 308, headers: { location: route.destination } });
  const canonical = "/cars/" + route.slug;

  if (slug === route.slug) return yield* new MakeAssetUnavailable();

  const meta = yield* makeAsset(
    assets,
    url,
    "/build-data/make-redirect/" + route.slug + "/index.html",
    method,
  );

  if (meta.status !== 200) return yield* new MakeAssetUnavailable();

  return HttpServerResponse.fromWeb(meta).pipe(
    HttpServerResponse.setStatus(308),
    HttpServerResponse.setHeader("location", canonical),
  );
});
