import { join } from "node:path";
import { buyerTelemetry } from "./alchemy.telemetry.ts";
import * as Command from "alchemy/Command";
import { fromEffect } from "alchemy/Output";
import { PgClient } from "@effect/sql-pg";
import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { MakePages } from "@junkyard-index/inventory/make-pages";
import { MakeRoutes } from "@junkyard-index/inventory/make-route";
import { landingInventory } from "./src/landing-inventory.ts";
import { readModelBuildInput } from "./src/model-publication.ts";
import { storeMakeBuildInput } from "./src/make-build-input.ts";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { readSiteCarSitemap } from "./src/site-car-sitemap.ts";
import { MakeBoard } from "@junkyard-index/inventory/car-catalog";
import { Config, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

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
  });

  const catalog = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

        const [facts] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              board: MakeBoard,
              chains: ChainPages,
              regions: RegionPages,
              makes: Schema.Struct({ pages: MakePages, routes: MakeRoutes }),
            }),
          ]),
        )(
          yield* sql`SELECT c.make_board AS board,d.chain_pages AS chains,h.region_pages AS regions,c.make_catalog AS makes FROM inventory.car_sitemap c
        JOIN inventory.directory_sitemap d ON d.kind='chains' JOIN inventory.directory_sitemap h ON h.kind='hubs'`,
        );

        const inventory = yield* landingInventory;

        const toLinks = (groups: typeof ChainPages.Type, prefix: string) =>
          groups.map(({ name, slug, yards }) => ({
            name,
            href: prefix + slug,
            yards: yards.length,
          }));

        return {
          ...facts,
          carSitemap: yield* readSiteCarSitemap,
          modelCatalog: yield* readModelBuildInput,
          landing: {
            ...inventory,
            regions: toLinks(facts.regions.regions, "/junkyards/"),
            chains: toLinks(facts.chains, "/chains/"),
          },
        };
      }),
    );
  }).pipe(Effect.provide(origin));

  const telemetry = yield* buyerTelemetry;

  return {
    PUBLIC_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
    VITE_JUNKYARD_TELEMETRY_TOKEN: telemetry?.token ?? "",
    LANDING_CATALOG_SHA256: yield* storeMakeBuildInput(JSON.stringify(catalog.landing)),
    CAR_SITEMAP_SHA256: yield* storeMakeBuildInput(JSON.stringify(catalog.carSitemap)),
    MODEL_CATALOG_SHA256: yield* storeMakeBuildInput(catalog.modelCatalog),
    MAKE_CATALOG_SHA256: yield* storeMakeBuildInput(JSON.stringify(catalog.makes)),
    CARS_MAKE_BOARD: JSON.stringify(catalog.board),
    CHAIN_PAGES: JSON.stringify(catalog.chains),
    REGION_PAGES: JSON.stringify(catalog.regions),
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
