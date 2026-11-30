import * as Command from "alchemy/Command";
import { PgClient } from "@effect/sql-pg";
import { ChainPages } from "@junkyard-index/inventory/chain-directory";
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
      Schema.Tuple([Schema.Struct({ board: MakeBoard, chains: ChainPages })]),
    )(
      yield* sql`SELECT c.make_board AS board,d.chain_pages AS chains FROM inventory.car_sitemap c
        JOIN inventory.directory_sitemap d ON d.kind='chains'`,
    );
  }).pipe(Effect.provide(origin));

  return yield* Command.Build("Site", {
    cwd: "../../marketing",
    command: "bun run build",
    outdir: "dist",
    env: {
      CARS_MAKE_BOARD: JSON.stringify(catalog.board),
      CHAIN_PAGES: JSON.stringify(catalog.chains),
    },
  });
}).pipe(Effect.orDie);
