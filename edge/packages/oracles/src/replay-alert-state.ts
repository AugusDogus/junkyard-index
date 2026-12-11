import { openLedger } from "./polar-transfer/archive.ts";
import { openBilling } from "./billing-transfer/capture.ts";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { openAlerts } from "./alert-transfer/capture.ts";
import { replayAlerts } from "./alert-transfer/replay.ts";
import { openArchive } from "./auth-transfer/archive.ts";
import { failed, protectDatabase } from "./auth-transfer/snapshot.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive, authArchive, target, billingArchive, admissionArchive] = process.argv.slice(2);

    if (!archive || !authArchive || !target)
      return yield* failed(
        "Pass the alert archive, auth archive and fenced SQLite recovery image.",
      );
    const capture = yield* openAlerts(archive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));

    const auth = yield* openArchive(authArchive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));

    const billing = billingArchive
      ? yield* openBilling(billingArchive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"))
      : undefined;

    const admission = admissionArchive
      ? yield* openLedger(admissionArchive, yield* Config.Redacted("AUTH_ARCHIVE_KEY"))
      : undefined;

    const result = yield* replayAlerts(capture, auth, target, billing, admission).pipe(
      Effect.provide(
        PgClient.layer({
          url: yield* Config.Redacted("PG_MIGRATION_URL"),
          maxConnections: 1,
          prepare: false,
        }),
      ),
      protectDatabase(
        "Alert recovery failed. Verify the fenced generation, publication history and foreign-key closure.",
      ),
    );

    console.log(JSON.stringify(result));
  }),
);
