import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Predicate, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { marketingSite } from "../alchemy.site.ts";
import { Api } from "./infrastructure/api-worker.ts";
import { Marketing } from "./infrastructure/marketing-worker.ts";
import { sitemapKind } from "./infrastructure/sitemap-route.ts";
import { marketingBuild, marketingCompatibility } from "./infrastructure/worker-build.ts";
import { hasOracleAccess, oracleKey, oracleKeyName } from "./infrastructure/oracle-access.ts";

const FetchBinding = Schema.declare(
  (value): value is { readonly fetch: (request: Request) => Promise<Response> } =>
    Predicate.hasProperty(value, "fetch") && Predicate.isFunction(value.fetch),
);

class AssetUnavailable extends Schema.TaggedError<AssetUnavailable>()("AssetUnavailable", {}) {}

const documents = new Set(["/home", "/privacy", "/terms"]);

const routes = new Set([
  ...documents,
  "/yards",
  "/opengraph-image",
  "/robots.txt",
  "/sitemap.xml",
  "/favicon.svg",
  "/icon.png",
  "/apple-icon.png",
]);

const redirect = (location: string) =>
  HttpServerResponse.empty({ status: 308, headers: { location } });

const serve = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  if (!(yield* hasOracleAccess(request.headers.authorization)))
    return HttpServerResponse.empty({ status: 401 });

  if (request.method !== "GET" && request.method !== "HEAD")
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
  const url = new URL(request.originalUrl);
  const path = url.pathname;

  const route = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;

  if (path !== route && !path.startsWith("//")) return redirect(route + url.search);

  if (path === "/yards") return redirect("/junkyards" + url.search);

  if (documents.has(path)) url.pathname = `${path}/index.html`;

  if (path === "/opengraph-image") url.pathname = "/social-card.png";
  const env = yield* Cloudflare.WorkerEnvironment;

  const inventory = sitemapKind(path) !== null;
  const missing = !routes.has(path) && !inventory && !path.startsWith("/_astro/");

  if (missing) url.pathname = "/404.html";
  const binding = inventory ? env[Api.LogicalId] : env.ASSETS;
  const headers = new Headers();

  if (inventory && request.headers.authorization)
    headers.set("authorization", request.headers.authorization);

  const response = yield* Schema.decodeUnknownEffect(FetchBinding)(binding).pipe(
    Effect.flatMap((target) =>
      Effect.tryPromise({
        try: () => target.fetch(new Request(url, { method: request.method, headers })),
        catch: () => new AssetUnavailable(),
      }),
    ),
    Effect.map(HttpServerResponse.fromWeb),
    Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
  );

  if (missing)
    return response.status === 200
      ? HttpServerResponse.setStatus(response, 404)
      : HttpServerResponse.empty({ status: 503 });

  if (path === "/home" && response.status === 200)
    return response.pipe(
      HttpServerResponse.setStatus(308),
      HttpServerResponse.setHeader("location", "/"),
    );

  return response;
});

export default Marketing.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };
    const site = yield* marketingSite;

    return {
      main: import.meta.url,
      build: marketingBuild,
      compatibility: marketingCompatibility,
      workersDev: true,
      env: { [oracleKeyName]: yield* oracleKey.pipe(Effect.orDie) },
      assets: {
        directory: site.outdir,
        hash: site.hash.output,
        htmlHandling: "none",
        notFoundHandling: "none",
        runWorkerFirst: true,
      },
    };
  }),
  Effect.gen(function* () {
    yield* Cloudflare.Workers.bindWorker(Api);

    return {
      fetch: serve.pipe(
        Effect.map(HttpServerResponse.setHeader("cache-control", "private, no-store")),
      ),
    };
  }),
);
