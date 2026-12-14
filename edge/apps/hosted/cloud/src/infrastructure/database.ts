import { PgClient } from "@effect/sql-pg";
import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Duration, Effect, Layer } from "effect";
import { databaseConnection } from "../../alchemy.database.ts";

// Build this layer inside each request scope. A Worker socket belongs to
// the invocation that opened it and cannot be retained for a later fetch.
export const connectRequestDatabase = (config: Cloudflare.Hyperdrive.Connection) =>
  Effect.gen(function* () {
    const binding = yield* Cloudflare.Hyperdrive.Connect(config);

    return Layer.unwrap(
      binding.connectionString.pipe(
        Effect.provide(RuntimeContext.phantom),
        Effect.map((url) =>
          PgClient.layer({
            url,
            maxConnections: 1,
            idleTimeout: Duration.seconds(20),
            prepare: false,
            connectTimeout: Duration.millis(2500),
            connectRetries: 1,
            applicationName: "junkyard-index-parallel",
          }),
        ),
      ),
    );
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding));

export const requestDatabase = Effect.flatMap(databaseConnection, connectRequestDatabase);
