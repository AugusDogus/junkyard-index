import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { openLedger } from "./polar-transfer/archive.ts";
import { importLedger } from "./polar-transfer/source.ts";
import { failed, protectDatabase } from "./auth-transfer/snapshot.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive] = process.argv.slice(2);

    if (!archive)
      return yield* failed("Pass the fenced encrypted webhook ledger archive filename.");
    const capture = yield* openLedger(archive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));

    const result = yield* importLedger(capture).pipe(
      Effect.provide(
        PgClient.layer({
          url: yield* Config.Redacted("PG_MIGRATION_URL"),
          maxConnections: 1,
          prepare: false,
        }),
      ),
      protectDatabase(
        "Webhook ledger import failed. Verify both frozen generations, migration 29 and settled provider effects.",
      ),
    );

    console.log(JSON.stringify(result));
  }),
);
