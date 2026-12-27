import { readSiteCatalog } from "./src/site-catalog.ts";
import { join } from "node:path";
import { buyerTelemetry } from "./alchemy.telemetry.ts";
import * as Command from "alchemy/Command";
import { fromEffect } from "alchemy/Output";
import { PgClient } from "@effect/sql-pg";
import { storeMakeBuildInput } from "./src/make-build-input.ts";
import { Config, Duration, Effect, Option } from "effect";

const siteEnvironment = Effect.gen(function* () {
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

  const catalog = yield* readSiteCatalog.pipe(Effect.provide(origin));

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
    DIRECTORY_BUILD_GENERATED_AT: String(catalog.generatedAt),
  };
}).pipe(Effect.orDie);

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
    env: fromEffect(siteEnvironment),
  });
}).pipe(Effect.orDie);
