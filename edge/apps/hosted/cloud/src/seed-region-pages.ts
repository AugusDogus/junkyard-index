import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import {
  RegionCapture,
  RegionPages,
  regionPages,
  ArrivalGroup,
} from "@junkyard-index/inventory/region-directory";
import { DirectoryPublicationFailed, verifiedDirectoryYards } from "./verified-directory-yards.ts";
import { regionPublicationAction, storeRegionPublication } from "./region-publication.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const seed = Effect.gen(function* () {
  const [file, expected] = process.argv.slice(2);

  if (!file || !expected)
    return yield* new DirectoryPublicationFailed({
      message: "Pass the private region capture path and its SHA-256.",
    });

  const body = yield* Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: () =>
      new DirectoryPublicationFailed({ message: "Could not read the private region capture." }),
  });

  if (createHash("sha256").update(body).digest("hex") !== expected)
    return yield* new DirectoryPublicationFailed({
      message: "Region capture checksum mismatch. Verify the input before publication.",
    });
  const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RegionCapture))(body);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.directory_sitemap IN SHARE ROW EXCLUSIVE MODE`;
      yield* sql`LOCK TABLE inventory.vehicle, inventory.yard IN SHARE MODE`;

      const published = yield* Schema.decodeUnknownEffect(RegionPages)(regionPages(capture));
      const publication = { capturedAt: capture.capturedAt, factsSha256: expected };
      const action = yield* regionPublicationAction(published, publication);

      if (action === "publish") {
        const yards = yield* verifiedDirectoryYards(capture);

        const arrivals = yield* Schema.decodeUnknownEffect(Schema.Array(ArrivalGroup))(
          yield* sql`SELECT source, state_abbr AS state, available_date AS available,
          observed_arrival_at::float8 AS observed, count(*)::int AS count
          FROM inventory.vehicle WHERE missing_since_at IS NULL
          AND (available_date IS NOT NULL OR observed_arrival_at IS NOT NULL)
          GROUP BY 1,2,3,4`,
        );

        const pages = yield* Schema.decodeUnknownEffect(RegionPages)(
          regionPages({ ...capture, yards, arrivals }),
        );

        if (!isDeepStrictEqual(pages, published))
          return yield* new DirectoryPublicationFailed({
            message:
              "Postgres region pages differ from the production directory at the capture time. Reconcile yard metadata and arrivals before publication.",
          });
      }

      if (action !== "duplicate") yield* storeRegionPublication(published, publication);

      return {
        regions: published.regions.length,
        yards: capture.yards.length,
        weekly: published.regions.reduce((total, region) => total + region.weekly, 0),
        bytes: Buffer.byteLength(JSON.stringify(published)),
        action,
      };
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* seed.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Verified region page publication", receipt);
  }),
);
