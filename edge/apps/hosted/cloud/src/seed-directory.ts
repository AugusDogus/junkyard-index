import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import {
  DirectoryCapture,
  DirectoryEntry,
  DirectoryMetadata,
  YardMakeCount,
  projectDirectory,
} from "@junkyard-index/inventory/directory-catalog";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Array as Arr, Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

class DirectorySeedFailed extends Schema.TaggedError<DirectorySeedFailed>()("DirectorySeedFailed", {
  message: Schema.String,
}) {}

const Kind = Schema.Literals(["hubs", "chains", "makes"]);

const compare = (expected: readonly DirectoryEntry[], actual: readonly DirectoryEntry[]) => {
  const reference = new Map(expected.map((row) => [row.path, row.modified]));
  const candidate = new Map(actual.map((row) => [row.path, row.modified]));

  return {
    missing: expected.flatMap((row) => (candidate.has(row.path) ? [] : [row.path])),
    extra: actual.flatMap((row) => (reference.has(row.path) ? [] : [row.path])),
    dates: actual.flatMap((row) =>
      reference.has(row.path) && row.modified !== reference.get(row.path) ? [row.path] : [],
    ),
    duplicates: expected.length - reference.size + actual.length - candidate.size,
  };
};

const sourceKey = (row: { readonly source: string; readonly code: string }) =>
  `${row.source}:${row.code}`;

const seed = Effect.gen(function* () {
  const [file, checksum, ...kinds] = process.argv.slice(2);
  const requested = yield* Schema.decodeUnknownEffect(Schema.NonEmptyArray(Kind))(kinds);

  if (!file || !checksum)
    return yield* new DirectorySeedFailed({
      message: "Pass the directory capture, its SHA-256 and the maps to verify and publish.",
    });

  const body = yield* Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: () =>
      new DirectorySeedFailed({ message: "Could not read the private directory capture." }),
  });

  if (createHash("sha256").update(body).digest("hex") !== checksum)
    return yield* new DirectorySeedFailed({ message: "Directory capture checksum mismatch." });
  const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DirectoryCapture))(body);
  const reference = projectDirectory(capture);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.directory_sitemap IN SHARE ROW EXCLUSIVE MODE`;
      yield* sql`LOCK TABLE inventory.vehicle, inventory.yard IN SHARE MODE`;

      const counts = yield* Schema.decodeUnknownEffect(Schema.NonEmptyArray(YardMakeCount))(
        yield* sql`SELECT source,location_code AS code,make,count(*)::integer AS count FROM inventory.vehicle WHERE missing_since_at IS NULL GROUP BY 1,2,3`,
      );

      const metadata = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            source: Schema.String,
            code: Schema.String,
            ...DirectoryMetadata.fields,
          }),
        ),
      )(yield* sql`SELECT source,code,name,city,state,operator FROM inventory.yard`);

      const meta = new Map(metadata.map((row) => [sourceKey(row), row]));
      const live = new Set(counts.map(sourceKey));

      const raw = new Set(
        capture.yards.flatMap((yard) => (yard.departedAt === null ? [sourceKey(yard)] : [])),
      );

      if (raw.size !== live.size || [...live].some((key) => !raw.has(key)))
        return yield* new DirectorySeedFailed({
          message:
            "The live yard roster differs between PlanetScale vehicles and the directory capture. Reconcile inventory before publication.",
        });

      const candidate = projectDirectory({
        ...capture,
        counts,
        yards: Arr.map(capture.yards, (yard) => ({
          ...yard,
          metadata: meta.get(sourceKey(yard)) ?? null,
        })),
      });

      for (const kind of requested) {
        const entries = yield* Schema.decodeUnknownEffect(Schema.NonEmptyArray(DirectoryEntry))(
          candidate[kind],
        );

        const diff = compare(reference[kind], entries);

        if (diff.missing.length || diff.extra.length || diff.dates.length || diff.duplicates) {
          yield* Effect.logWarning("Directory sitemap comparison failed", { kind, ...diff });

          return yield* new DirectorySeedFailed({
            message: `The ${kind} map differs from the production projection. The bootstrap transaction will roll back.`,
          });
        }

        const json = JSON.stringify(entries.toSorted((a, b) => a.path.localeCompare(b.path)));
        yield* sql`INSERT INTO inventory.directory_sitemap(kind,entries,projection_sequence,captured_at,capture_sha256)
        VALUES (${kind},${json}::jsonb,${capture.checkpoint},${capture.capturedAt},${checksum})
        ON CONFLICT(kind) DO NOTHING`;

        const [stored] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ matched: Schema.Boolean })]),
        )(
          yield* sql`SELECT entries=${json}::jsonb AND projection_sequence=${capture.checkpoint} AND captured_at=${capture.capturedAt} AND capture_sha256=${checksum} AS matched FROM inventory.directory_sitemap WHERE kind=${kind}`,
        );

        if (!stored.matched)
          return yield* new DirectorySeedFailed({
            message: `The stored ${kind} map belongs to a different bootstrap. Verify its publication before replacing it.`,
          });

        if (kind === "hubs") {
          if (!isDeepStrictEqual(reference.legacyPypPaths, candidate.legacyPypPaths))
            return yield* new DirectorySeedFailed({
              message:
                "Pick Your Part code destinations differ from the captured directory. Reconcile yard identities before publication.",
            });
          const paths = JSON.stringify(candidate.legacyPypPaths);
          yield* sql`UPDATE inventory.directory_sitemap SET legacy_pyp_paths=${paths}::jsonb
            WHERE kind='hubs' AND legacy_pyp_paths IS NULL`;

          const [verification] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ matched: Schema.Boolean })]),
          )(
            yield* sql`SELECT legacy_pyp_paths=${paths}::jsonb AS matched FROM inventory.directory_sitemap WHERE kind='hubs'`,
          );

          if (!verification.matched)
            return yield* new DirectorySeedFailed({
              message:
                "Stored Pick Your Part destinations differ from the verified directory. Check the publication before replacing it.",
            });
        }
      }

      return requested.map((kind) => ({
        kind,
        urls: candidate[kind].length,
        checkpoint: capture.checkpoint,
        liveYards: live.size,
      }));
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* seed.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Verified directory sitemap bootstrap", { receipt });
  }),
);
