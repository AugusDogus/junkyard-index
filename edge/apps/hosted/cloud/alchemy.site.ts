import * as Command from "alchemy/Command";
import { PgClient } from "@effect/sql-pg";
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

    return yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ board: MakeBoard })]))(
      yield* sql`SELECT make_board AS board FROM inventory.car_sitemap`,
    );
  }).pipe(Effect.provide(origin));

  return yield* Command.Build("Site", {
    cwd: "../../marketing",
    command: "bun run build",
    outdir: "dist",
    env: { CARS_MAKE_BOARD: JSON.stringify(catalog.board) },
  });
}).pipe(Effect.orDie);
