import { readCachedSiteCatalog, r2SiteCatalogStore } from "./src/site-catalog-cache.ts";
import { join } from "node:path";
import { buyerTelemetry } from "./alchemy.telemetry.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Command from "alchemy/Command";
import * as Output from "alchemy/Output";
import { Stage } from "alchemy/Stage";
import { PgClient } from "@effect/sql-pg";
import { dashboardAssets } from "./src/infrastructure/dashboard-assets-bucket.ts";
import { storeMakeBuildInput } from "./src/make-build-input.ts";
import { Config, Context, Deferred, Duration, Effect, Exit, Option } from "effect";

class SiteCatalogBucket extends Context.Service<SiteCatalogBucket, string>()("SiteCatalogBucket") {}

export const memoizeSiteEnvironment = <A, E, R>(
  build: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Config.ConfigError, R | Stage> => {
  const cache = new Map<string, Deferred.Deferred<A, E>>();

  return Effect.gen(function* () {
    const telemetry = yield* buyerTelemetry;

    const key = JSON.stringify([
      yield* Stage,
      yield* Config.NonEmptyString("PG_ORIGIN_HOST"),
      6432,
      yield* Config.NonEmptyString("PG_ORIGIN_DATABASE"),
      yield* Config.NonEmptyString("PG_ORIGIN_USER"),
      telemetry?.token ?? "",
      telemetry?.host ?? "",
    ]);

    return yield* Effect.uninterruptibleMask((restore) => {
      const cached = cache.get(key);

      if (cached !== undefined) return restore(Deferred.await(cached));

      const pending = Deferred.makeUnsafe<A, E>();
      cache.set(key, pending);

      return restore(build).pipe(
        Effect.onExit((exit) => {
          if (Exit.isFailure(exit) && cache.get(key) === pending) cache.delete(key);

          return Deferred.done(pending, exit);
        }),
      );
    });
  });
};

const buildSiteEnvironment = Effect.gen(function* () {
  const origin = PgClient.layer({
    host: yield* Config.NonEmptyString("PG_ORIGIN_HOST"),
    port: 6432,
    database: yield* Config.NonEmptyString("PG_ORIGIN_DATABASE"),
    username: yield* Config.NonEmptyString("PG_ORIGIN_USER"),
    password: yield* Config.Redacted("PG_ORIGIN_PASSWORD"),
    ssl: { rejectUnauthorized: true },
    maxConnections: 1,
    prepare: false,
    connectTimeout: Duration.seconds(30),
    connectRetries: 3,
  });

  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const store = r2SiteCatalogStore(accountId, yield* SiteCatalogBucket);
  const catalog = yield* readCachedSiteCatalog(yield* Stage, store).pipe(Effect.provide(origin));

  const telemetry = yield* buyerTelemetry;

  return {
    PUBLIC_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
    PUBLIC_JUNKYARD_TELEMETRY_HOST: telemetry?.host ?? "",
    VITE_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
    VITE_JUNKYARD_TELEMETRY_HOST: telemetry?.host ?? "",
    LANDING_CATALOG_SHA256: yield* storeMakeBuildInput(JSON.stringify(catalog.landing)),
    CAR_SITEMAP_SHA256: yield* storeMakeBuildInput(JSON.stringify(catalog.carSitemap)),
    MODEL_CATALOG_SHA256: yield* storeMakeBuildInput(catalog.modelCatalog),
    MAKE_CATALOG_SHA256: yield* storeMakeBuildInput(JSON.stringify(catalog.makes)),
    CARS_MAKE_BOARD: JSON.stringify(catalog.board),
    CHAIN_PAGES: JSON.stringify(catalog.chains),
    REGION_PAGES: JSON.stringify(catalog.regions),
  };
});

const siteEnvironment = memoizeSiteEnvironment(buildSiteEnvironment).pipe(Effect.orDie);

export const marketingSite = Effect.gen(function* () {
  const artifact = yield* Config.option(Config.NonEmptyString("JUNKYARD_SITE_ARTIFACT_DIR"));

  if (Option.isSome(artifact)) {
    return yield* Command.Build("Site", {
      command: "bash scripts/verify-site-artifact.sh",
      env: { JUNKYARD_SITE_ARTIFACT_DIR: artifact.value },
      outdir: join(artifact.value, "site"),
      memo: { include: ["scripts/verify-site-artifact.sh", join(artifact.value, "site.sha256")] },
    });
  }

  return yield* Command.Build("Site", {
    cwd: "../../..",
    command: "bun run build:site",
    outdir: "apps/hosted/cloud/.generated/site",
    env: (yield* dashboardAssets).bucketName.pipe(
      Output.mapEffect((b) => siteEnvironment.pipe(Effect.provideService(SiteCatalogBucket, b))),
    ),
  });
}).pipe(Effect.orDie);
