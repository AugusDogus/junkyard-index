import { readSiteCatalog } from "./src/site-catalog.ts";
import {
  computeSiteCatalogProjectionSha256,
  openR2SiteCatalogCacheStore,
  readCachedSiteCatalog,
  type SiteCatalogCacheStore,
} from "./src/site-catalog-cache.ts";
import { join } from "node:path";
import { buyerTelemetry } from "./alchemy.telemetry.ts";
import * as Command from "alchemy/Command";
import * as Output from "alchemy/Output";
import { Stage } from "alchemy/Stage";
import { PgClient } from "@effect/sql-pg";
import { storeMakeBuildInput } from "./src/make-build-input.ts";
import { Config, Deferred, Duration, Effect, Exit, Option } from "effect";

const DISABLED_CACHE_MODES = new Set(["bypass", "off", "false", "0"]);

interface ResolvedSiteCatalogCache {
  readonly store: SiteCatalogCacheStore | null;
  readonly projectionSha256: string;
}

const DISABLED_SITE_CATALOG_CACHE: ResolvedSiteCatalogCache = {
  store: null,
  projectionSha256: "",
};

export const memoizeSiteEnvironment = <A, E, R>(
  build: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Config.ConfigError, R | Stage> => {
  const cache = new Map<string, Deferred.Deferred<A, E>>();

  return Effect.gen(function* () {
    const telemetry = yield* buyerTelemetry;
    const cacheMode = yield* Config.String("SITE_CATALOG_CACHE").pipe(Config.withDefault("auto"));

    const key = JSON.stringify([
      yield* Stage,
      yield* Config.NonEmptyString("PG_ORIGIN_HOST"),
      6432,
      yield* Config.NonEmptyString("PG_ORIGIN_DATABASE"),
      yield* Config.NonEmptyString("PG_ORIGIN_USER"),
      telemetry?.token ?? "",
      telemetry?.host ?? "",
      cacheMode.trim().toLowerCase(),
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

const resolveSiteCatalogCache = (
  accountId: string | null,
  bucket: string | null,
): Effect.Effect<ResolvedSiteCatalogCache, Config.ConfigError> =>
  Effect.gen(function* () {
    const cacheMode = (yield* Config.String("SITE_CATALOG_CACHE").pipe(Config.withDefault("auto")))
      .trim()
      .toLowerCase();

    if (accountId === null || bucket === null || DISABLED_CACHE_MODES.has(cacheMode)) {
      return DISABLED_SITE_CATALOG_CACHE;
    }

    const projectionResult = yield* Effect.try(() => computeSiteCatalogProjectionSha256()).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error) =>
        Effect.logWarning(
          "Site catalog projection hash computation failed; falling back to direct database read",
          { error: String(error) },
        ).pipe(Effect.as({ ok: false as const })),
      ),
    );

    if (!projectionResult.ok) return DISABLED_SITE_CATALOG_CACHE;

    const store = yield* openR2SiteCatalogCacheStore(accountId, bucket).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "Site catalog R2 cache session unavailable; falling back to direct database read",
          { reason: error.reason, message: error.message },
        ).pipe(Effect.as<SiteCatalogCacheStore | null>(null)),
      ),
    );

    return { store, projectionSha256: projectionResult.value };
  });

const buildSiteEnvironment = (accountId: string | null, bucket: string | null) =>
  Effect.gen(function* () {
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

    const { store, projectionSha256 } = yield* resolveSiteCatalogCache(accountId, bucket);

    const { catalog } = yield* readCachedSiteCatalog(store, projectionSha256, readSiteCatalog).pipe(
      Effect.provide(origin),
    );

    const telemetry = yield* buyerTelemetry;

    return {
      PUBLIC_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
      PUBLIC_JUNKYARD_TELEMETRY_HOST: telemetry?.host ?? "",
      VITE_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
      VITE_JUNKYARD_TELEMETRY_HOST: telemetry?.host ?? "",
      LANDING_CATALOG_SHA256: yield* storeMakeBuildInput(catalog.landing),
      CAR_SITEMAP_SHA256: yield* storeMakeBuildInput(catalog.carSitemap),
      MODEL_CATALOG_SHA256: yield* storeMakeBuildInput(catalog.modelCatalog),
      MAKE_CATALOG_SHA256: yield* storeMakeBuildInput(catalog.makes),
      CARS_MAKE_BOARD: catalog.board,
      CHAIN_PAGES: catalog.chains,
      REGION_PAGES: catalog.regions,
    };
  });

const siteEnvironmentCache = new Map<string, Effect.Effect<Record<string, string>, never, Stage>>();

const siteEnvironmentFor = (accountId: string | null, bucket: string | null) => {
  const targetKey = `${accountId ?? ""}:${bucket ?? ""}`;
  const existing = siteEnvironmentCache.get(targetKey);

  if (existing !== undefined) return existing;

  const entry = memoizeSiteEnvironment(buildSiteEnvironment(accountId, bucket)).pipe(Effect.orDie);
  siteEnvironmentCache.set(targetKey, entry);

  return entry;
};

export const marketingSite = (accountId: string, bucketName: Output.Output<string>) =>
  Effect.gen(function* () {
    const artifact = yield* Config.option(Config.NonEmptyString("JUNKYARD_SITE_ARTIFACT_DIR"));

    if (Option.isSome(artifact)) {
      return yield* Command.Build("Site", {
        command: "bash scripts/verify-site-artifact.sh",
        env: { JUNKYARD_SITE_ARTIFACT_DIR: artifact.value },
        outdir: join(artifact.value, "site"),
        memo: { include: ["scripts/verify-site-artifact.sh", join(artifact.value, "site.sha256")] },
      });
    }

    const stage = yield* Stage;

    const env =
      stage === "production"
        ? bucketName.pipe(Output.mapEffect((bucket) => siteEnvironmentFor(accountId, bucket)))
        : Output.fromEffect(siteEnvironmentFor(null, null));

    return yield* Command.Build("Site", {
      cwd: "../../..",
      command: "bun run build:site",
      outdir: "apps/hosted/cloud/.generated/site",
      env,
    });
  }).pipe(Effect.orDie);
