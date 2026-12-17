import { PgClient } from "@effect/sql-pg";
import * as Alchemy from "alchemy";
import { postgresState } from "alchemy/State/PostgresState";
import { Config, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

export const stackState = process.env.ALCHEMY_STATE_DATABASE_URL
  ? Layer.unwrap(
      Effect.map(SqlClient.SqlClient, (client) =>
        postgresState({
          client,
          lockKeyPrefix: "jyi-alchemy",
        }),
      ),
    ).pipe(
      Layer.provide(
        PgClient.layerConfig({
          url: Config.Redacted("ALCHEMY_STATE_DATABASE_URL"),
          maxConnections: Config.succeed(3),
        }),
      ),
      Layer.orDie,
    )
  : Alchemy.localState();
