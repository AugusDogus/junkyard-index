import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import {
  DirectoryReconciliation,
  reconcileAcceptedYardDirectory,
} from "./publication/reconcile-directory.ts";
import { conflict } from "./publication/source-policy.ts";

NodeRuntime.runMain(
  Effect.gen(function* () {
    const [file, ...extra] = process.argv.slice(2);

    if (!file || extra.length)
      return yield* conflict(
        "Pass one private JSON file with the accepted run identity and normalized parts.",
      );

    const content = yield* Effect.tryPromise({
      try: () => Bun.file(file).text(),
      catch: () => conflict("Could not read the private accepted-run proof file."),
    });

    const proof = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DirectoryReconciliation))(
      content,
      { onExcessProperty: "error" },
    ).pipe(
      Effect.mapError(() =>
        conflict("The private proof must contain the accepted run identity and normalized parts."),
      ),
    );

    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* reconcileAcceptedYardDirectory(proof).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Reconciled accepted yard directory", receipt);
  }),
);
