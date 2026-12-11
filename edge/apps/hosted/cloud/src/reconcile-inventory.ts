import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { InventorySeedError } from "./inventory/snapshot.ts";
import { loadSnapshot, verifyInventory } from "./inventory/load-snapshot.ts";
import { applySnapshot } from "./inventory/apply-snapshot.ts";

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

const reconcile = Effect.gen(function* () {
  const [previousFile, parent, file, sha256] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.NonEmptyString, digest, Schema.NonEmptyString, digest]),
  )(process.argv.slice(2)).pipe(
    Effect.mapError(
      () =>
        new InventorySeedError({
          message:
            "Pass the previous capture and its SHA-256, followed by the new capture and its SHA-256.",
        }),
    ),
  );

  if (parent === sha256)
    return yield* new InventorySeedError({
      message: "Both checksums identify the same snapshot. Supply a newer capture to reconcile.",
    });
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.seed, inventory.reconciliation, inventory.crawl_publication, inventory.yard, inventory.vehicle, search.vehicle, search.facet_count IN SHARE ROW EXCLUSIVE MODE`;

      const [head] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ head: digest, parent: Schema.NullOr(digest) })]),
      )(
        yield* sql`SELECT coalesce(r.sha256,s.sha256) AS head,r.parent_sha256 AS parent FROM inventory.seed s
      LEFT JOIN LATERAL (SELECT sha256,parent_sha256 FROM inventory.reconciliation ORDER BY revision DESC LIMIT 1) r ON true`,
      );

      if (head.head === sha256 && head.parent === parent) {
        yield* verifyInventory(yield* loadSnapshot(file, sha256, "verify"));

        return { status: "previously verified" };
      }

      if (head.head !== parent)
        return yield* new InventorySeedError({
          message:
            "The candidate is at a different inventory revision. Retrieve its current capture and compare before applying a new one.",
        });

      const ancestor = yield* sql`SELECT sha256 FROM inventory.seed WHERE sha256=${sha256}
        UNION ALL SELECT sha256 FROM inventory.reconciliation WHERE sha256=${sha256}`;

      if (ancestor.length)
        return yield* new InventorySeedError({
          message:
            "The requested target is an earlier inventory revision. Use a fresh production capture for reconciliation.",
        });

      if ((yield* sql`SELECT FROM inventory.crawl_publication LIMIT 1`).length)
        return yield* new InventorySeedError({
          message:
            "Independent crawls have published inventory. Compare the production capture as an oracle without replacing the parallel roster.",
        });
      const previous = yield* loadSnapshot(previousFile, parent, "verify");
      yield* verifyInventory(previous);
      yield* Effect.logInfo("Verified previous candidate inventory");
      yield* sql`CREATE TEMP TABLE incoming_yard (LIKE inventory.yard INCLUDING INDEXES) ON COMMIT DROP`;
      yield* sql`CREATE TEMP TABLE incoming_vehicle (LIKE inventory.vehicle INCLUDING INDEXES) ON COMMIT DROP`;
      const next = yield* loadSnapshot(file, sha256, "staging");
      yield* sql`ANALYZE incoming_yard`;
      yield* sql`ANALYZE incoming_vehicle`;
      yield* Effect.logInfo("Staged checksum-verified inventory", {
        yards: next.yard.count,
        vehicles: next.vehicle.count,
      });
      const receipt = yield* applySnapshot;
      yield* verifyInventory(next);
      yield* sql`INSERT INTO inventory.reconciliation(parent_sha256, sha256,yards,vehicles)
    VALUES(${parent},${sha256},${next.yard.count},${next.vehicle.count})`;

      return { status: "published", ...receipt, tables: next };
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* reconcile.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Inventory reconciliation", receipt);
  }),
);
