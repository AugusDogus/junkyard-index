import * as Command from "alchemy/Command";
import { PgClient } from "@effect/sql-pg";
import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { MakePages } from "@junkyard-index/inventory/make-pages";
import { MakeRoutes } from "@junkyard-index/inventory/make-route";
import { storeMakeBuildInput } from "./src/make-build-input.ts";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { MakeBoard } from "@junkyard-index/inventory/car-catalog";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const marketingSite = Effect.gen(function* () {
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

  const [catalog] = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          board: MakeBoard,
          chains: ChainPages,
          regions: RegionPages,
          modelCatalog: Schema.NonEmptyString,
          makes: Schema.Struct({ pages: MakePages, routes: MakeRoutes }),
        }),
      ]),
    )(
      yield* sql`SELECT c.make_board AS board,d.chain_pages AS chains,h.region_pages AS regions,c.make_catalog AS makes,c.model_catalog::text AS "modelCatalog" FROM inventory.car_sitemap c
        JOIN inventory.directory_sitemap d ON d.kind='chains' JOIN inventory.directory_sitemap h ON h.kind='hubs'`,
    );
  }).pipe(Effect.provide(origin));

  return yield* Command.Build("Site", {
    cwd: "../../..",
    command: "bun run build:site",
    outdir: "apps/hosted/cloud/.generated/site",
    env: {
      MODEL_CATALOG_SHA256: yield* storeMakeBuildInput(catalog.modelCatalog),
      MAKE_CATALOG_SHA256: yield* storeMakeBuildInput(JSON.stringify(catalog.makes)),
      CARS_MAKE_BOARD: JSON.stringify(catalog.board),
      CHAIN_PAGES: JSON.stringify(catalog.chains),
      REGION_PAGES: JSON.stringify(catalog.regions),
    },
  });
}).pipe(Effect.orDie);
