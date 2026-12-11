import { createHash } from "node:crypto";
import { BristolAcceptedReceipt } from "@junkyard-index/crawlers/bristol-accepted-receipt";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { InventorySeedError } from "./inventory/snapshot.ts";

const seed = Effect.gen(function* () {
  const path = process.argv[2],
    expected = process.argv[3];

  if (!path || !expected || !/^[a-f0-9]{64}$/.test(expected))
    return yield* new InventorySeedError({
      message: "Pass the private Bristol publication receipt and its SHA-256.",
    });

  const bytes = yield* Effect.tryPromise({
    try: () => Bun.file(path).bytes(),
    catch: () =>
      new InventorySeedError({ message: "Cannot read the private Bristol publication receipt." }),
  });

  if (createHash("sha256").update(bytes).digest("hex") !== expected)
    return yield* new InventorySeedError({
      message:
        "Bristol publication receipt checksum differs. Restore the verified production receipt.",
    });

  const row = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BristolAcceptedReceipt))(
    new TextDecoder().decode(bytes),
    { onExcessProperty: "error" },
  ).pipe(
    Effect.mapError(
      () =>
        new InventorySeedError({
          message:
            "The receipt lacks a successful, accepted Bristol inventory publication. Restore the verified production capture.",
        }),
    ),
  );

  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.crawl_publication,inventory.accepted_census_baseline IN SHARE ROW EXCLUSIVE MODE`;

      const previous =
        yield* sql`SELECT sha256=${expected} AND run_id=${row.runId} AND source_run_id=${row.sourceRunId}
      AND published_at=${row.publishedAt} AND accepted=${row.uniqueVehicles} AS identical
      FROM inventory.accepted_census_baseline WHERE source='alshned' AND yard='bristol'`;

      if (previous.length) {
        if (previous[0]?.identical === true)
          return { status: "already-seeded", accepted: row.uniqueVehicles };

        return yield* new InventorySeedError({
          message:
            "Bristol already has a different bootstrap. Verify the existing receipt before changing its baseline.",
        });
      }

      const independent =
        yield* sql`SELECT 1 FROM inventory.crawl_publication WHERE source='alshned' AND yard='bristol' LIMIT 1`;

      if (independent.length)
        return yield* new InventorySeedError({
          message:
            "Bristol already has an independent census. Refusing to install a historical bootstrap after publication.",
        });

      yield* sql`INSERT INTO inventory.accepted_census_baseline(source,yard,run_id,source_run_id,published_at,accepted,sha256)
      VALUES (${row.source},'bristol',${row.runId},${row.sourceRunId},${row.publishedAt},${row.uniqueVehicles},${expected})`;

      return { status: "seeded", accepted: row.uniqueVehicles };
    }),
  );
});

console.log(
  await Effect.runPromise(
    Effect.gen(function* () {
      const url = yield* Config.Redacted("PG_MIGRATION_URL");

      return yield* seed.pipe(
        Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      );
    }),
  ),
);
