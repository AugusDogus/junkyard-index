import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { openAlerts } from "./alert-transfer/capture.ts";
import { importAlertState } from "./alert-transfer/import.ts";
import { failed, protectDatabase } from "./auth-transfer/snapshot.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive] = process.argv.slice(2);

    if (!archive) return yield* failed("Pass the fenced encrypted alert archive filename.");
    const capture = yield* openAlerts(archive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));

    const result = yield* importAlertState(capture).pipe(
      Effect.provide(
        PgClient.layer({
          url: yield* Config.Redacted("PG_MIGRATION_URL"),
          maxConnections: 1,
          prepare: false,
        }),
      ),
      protectDatabase(
        "Alert import failed. Verify migrations 24 and 27, generation, uniqueness and owner constraints.",
      ),
    );

    console.log(JSON.stringify(result));
  }),
);
