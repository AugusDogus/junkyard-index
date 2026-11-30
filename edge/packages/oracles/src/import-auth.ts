import { PgClient } from "@effect/sql-pg";
import { Cause, Config, Effect, Result } from "effect";
import { openArchive } from "./auth-transfer/archive.ts";
import { importAuth } from "./auth-transfer/import.ts";
import { failed, receipts, TransferFailure } from "./auth-transfer/snapshot.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive] = process.argv.slice(2);

    if (!archive) return yield* failed("Pass the encrypted auth archive filename.");
    const snapshot = yield* openArchive(archive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const generation = yield* importAuth(snapshot).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.catchCause((cause) => {
        const error = Cause.findError(cause);

        return Effect.fail(
          Result.isSuccess(error) && error.success instanceof TransferFailure
            ? error.success
            : failed(
                "Auth import failed. Verify destination constraints and migration 21. Prior rows are preserved.",
              ),
        );
      }),
    );

    console.log(JSON.stringify({ generation, tables: receipts(snapshot) }));
  }),
);
