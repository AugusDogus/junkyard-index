import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { openBilling } from "./billing-transfer/capture.ts";
import { importOperations } from "./billing-transfer/database.ts";
import { failed, protectDatabase } from "./auth-transfer/snapshot.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive] = process.argv.slice(2);

    if (!archive) return yield* failed("Pass the fenced encrypted billing archive filename.");
    const capture = yield* openBilling(archive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));

    const result = yield* importOperations(capture).pipe(
      Effect.provide(
        PgClient.layer({
          url: yield* Config.Redacted("PG_MIGRATION_URL"),
          maxConnections: 1,
          prepare: false,
        }),
      ),
      protectDatabase(
        "Billing import failed. Verify migration 28, account generation and ownership constraints.",
      ),
    );

    console.log(JSON.stringify(result));
  }),
);
