import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { openArchive } from "./auth-transfer/archive.ts";
import { replayAuth } from "./auth-transfer/replay.ts";
import { failed, protectDatabase } from "./auth-transfer/snapshot.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive, target] = process.argv.slice(2);

    if (!archive || !target)
      return yield* failed(
        "Pass the original encrypted archive and the fenced legacy SQLite rollback destination.",
      );
    const snapshot = yield* openArchive(archive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const result = yield* replayAuth(snapshot, target).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      protectDatabase("Auth replay failed. Inspect the journal and recheck both fenced databases."),
    );

    console.log(JSON.stringify(result));
  }),
);
