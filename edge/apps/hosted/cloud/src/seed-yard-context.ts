import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PgClient } from "@effect/sql-pg";
import { DirectoryEntry } from "@junkyard-index/inventory/directory-catalog";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { YardContext, YardContextInput } from "@junkyard-index/inventory/yard-context";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { Clock, Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { YardTaxonomy } from "./yard/stored-context.ts";
import { DirectoryPublicationFailed } from "./verified-directory-yards.ts";

const fail = (message: string) => new DirectoryPublicationFailed({ message });
const key = (row: { source: string; code: string }) => JSON.stringify([row.source, row.code]);

const read = Effect.fnUntraced(function* (path: string, sha: string) {
  const bytes = yield* Effect.tryPromise({
    try: () => Bun.file(path).bytes(),
    catch: () => fail("Could not read a private yard publication input."),
  });

  if (createHash("sha256").update(bytes).digest("hex") !== sha)
    return yield* fail(
      "Yard publication input failed its SHA-256 check. Restore the verified capture.",
    );

  return new TextDecoder().decode(bytes);
});

const verifyInventory = Effect.fnUntraced(function* (
  inputs: readonly (typeof YardContextInput.Type)[],
) {
  const sql = yield* SqlClient.SqlClient;

  const inventory = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({ source: IngestionSource, code: Schema.String, count: Schema.Natural }),
    ),
  )(
    yield* sql`SELECT source,location_code AS code,count(*)::int AS count FROM inventory.vehicle WHERE missing_since_at IS NULL GROUP BY 1,2`,
  );

  const metadata = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        source: IngestionSource,
        code: Schema.String,
        metadata: YardContextInput.fields.metadata,
      }),
    ),
  )(
    yield* sql`SELECT source,code,jsonb_build_object('name',name,'city',city,'state',state,'operator',operator,'address',address,'postalCode',postal_code,'lat',lat,'lng',lng,'websiteUrl',website_url,'phone',phone) AS metadata FROM inventory.yard`,
  );

  const counts = new Map(inventory.map((row) => [key(row), row.count]));
  const contacts = new Map(metadata.map((row) => [key(row), row.metadata]));

  for (const row of inputs) {
    if (
      (counts.get(key(row)) ?? 0) !== row.count ||
      !isDeepStrictEqual(contacts.get(key(row)) ?? null, row.metadata)
    )
      return yield* fail(
        "A captured yard count or contact differs from Postgres. Reconcile inventory before publication.",
      );
    counts.delete(key(row));
  }

  if (counts.size)
    return yield* fail(
      "Postgres has additional live yards. Reconcile inventory before publication.",
    );
});

const seed = Effect.gen(function* () {
  const [path, sha, factsPath, factsSha, mode, ...extra] = process.argv.slice(2);
  const attach = mode === "--attach-verified-bootstrap";

  if (!path || !sha || !factsPath || !factsSha || (mode && !attach) || extra.length)
    return yield* fail(
      "Pass the private yard context capture, its SHA-256, the directory capture and its SHA-256.",
    );

  const facts = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(YardDirectoryCapture))(
    yield* read(factsPath, factsSha),
  );

  const body = yield* read(path, sha);

  const inputs = yield* Effect.forEach(body.trimEnd().split("\n"), (line) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(YardContextInput))(line, {
      onExcessProperty: "error",
    }),
  );

  const now = yield* Clock.currentTimeMillis;

  if (
    facts.capturedAt > now ||
    facts.publications.some(
      (p) => !Schema.is(IngestionSource)(p.source) || (p.publishedAt ?? 0) > facts.capturedAt,
    ) ||
    facts.ownerHidden.some((source) => !Schema.is(IngestionSource)(source)) ||
    new Set(facts.publications.map((p) => p.source)).size !== facts.publications.length
  )
    return yield* fail(
      "Directory capture has an unknown source, duplicate publication or future timestamp.",
    );
  const active = new Map(facts.yards.map((row) => [key(row), row]));

  if (active.size !== facts.yards.length || new Set(inputs.map(key)).size !== inputs.length)
    return yield* fail("Duplicate physical yard in the context or directory capture.");

  for (const row of inputs) {
    if (
      [row.publishedAt, row.departedAt, row.check?.at, row.check?.lastArrivalAt].some(
        (at) => at !== undefined && at !== null && at > facts.capturedAt,
      )
    )
      return yield* fail(
        "Yard evidence postdates the directory visibility snapshot. Reconcile the captures.",
      );

    if (row.departedAt !== null) {
      if (row.count !== 0) return yield* fail("A departed yard retains a positive vehicle count.");
      continue;
    }

    const directory = active.get(key(row));

    const visibleFields = yield* Schema.decodeUnknownEffect(
      YardDirectoryCapture.fields.yards.value,
    )(row);

    if (!isDeepStrictEqual(visibleFields, directory))
      return yield* fail(
        "The raw context and directory disagree on a live yard's identity, last check or count.",
      );
    active.delete(key(row));
  }

  if (active.size) return yield* fail("The context capture omitted live directory yards.");
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.yard, inventory.vehicle, inventory.directory_sitemap,inventory.car_sitemap IN SHARE MODE`;
      yield* sql`LOCK TABLE inventory.yard_page_publication,inventory.yard_page_context IN SHARE ROW EXCLUSIVE MODE`;

      if (!attach) yield* verifyInventory(inputs);

      const published = YardContext.contexts(inputs, facts);

      if (!published.length)
        return yield* fail("Yard page publication must contain a routed yard.");

      const [directory] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Struct({ entries: Schema.Array(DirectoryEntry), taxonomy: YardTaxonomy }),
        ]),
      )(
        yield* sql`SELECT d.entries,c.make_catalog->'pages' AS taxonomy FROM inventory.directory_sitemap d CROSS JOIN inventory.car_sitemap c WHERE d.kind='hubs' AND d.region_pages IS NOT NULL`,
      );

      const projected = published.map(({ yard }) => ({
        path: yard.path.href,
        modified: yard.dormant ? Date.parse(yard.dormant.since) : yard.publishedAt,
      }));

      const order = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);

      const existing = directory.entries
        .filter((e) => /^\/junkyards\/[^/]+\/[^/]+$/u.test(e.path))
        .sort(order);

      if (!isDeepStrictEqual(existing, projected.sort(order)))
        return yield* fail("The yard paths or publication dates differ from the parallel sitemap.");

      const previous =
        yield* sql`SELECT context_sha256=${sha} AND facts_sha256=${factsSha} AND captured_at=${facts.capturedAt} AND pages=${published.length} AND taxonomy=${JSON.stringify(directory.taxonomy)}::jsonb AS identical FROM inventory.yard_page_publication`;

      if (previous.length && previous[0]?.identical !== true)
        return yield* fail(
          "Yard pages already contain a different publication. Review the prior receipt before replacing it.",
        );

      if (attach && !previous.length)
        return yield* fail(
          "Verified history can only be attached to an existing bootstrap. Seed a new directory against live inventory.",
        );

      if (!previous.length) {
        yield* sql`INSERT INTO inventory.yard_page_publication VALUES(true,${sha},${factsSha},${facts.capturedAt},${published.length},${JSON.stringify(directory.taxonomy)}::jsonb)`;
        yield* sql`INSERT INTO inventory.yard_page_context(path,source,code,context) SELECT v #>> '{yard,path,href}',v #>> '{yard,source}',v #>> '{yard,code}',v FROM jsonb_array_elements(${JSON.stringify(published)}::jsonb) v`;
      }

      const [receipt] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ identical: Schema.Boolean })]),
      )(
        yield* sql`SELECT (SELECT count(*) FROM inventory.yard_page_context)=${published.length}
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${JSON.stringify(published)}::jsonb) v LEFT JOIN inventory.yard_page_context c ON c.path=v #>> '{yard,path,href}' WHERE c.context IS DISTINCT FROM v) AS identical`,
      );

      if (!receipt.identical)
        return yield* fail(
          "Stored yard contexts differ on read-back. The transaction will roll back.",
        );

      const raw = JSON.stringify(inputs);
      yield* sql`INSERT INTO inventory.native_yard_directory(singleton,inputs)
        VALUES(true,${raw}::jsonb) ON CONFLICT DO NOTHING`;

      const attached = yield* sql`SELECT FROM inventory.native_yard_directory
        WHERE singleton AND committed_at IS NULL AND inputs=${raw}::jsonb`;

      if (!attached.length)
        return yield* fail(
          "The native directory has a different input or a later publication. The bootstrap was preserved.",
        );

      return {
        status: previous.length ? "already-seeded" : "seeded",
        raw: inputs.length,
        pages: published.length,
      };
    }),
  );
});

console.log(
  await Effect.runPromise(
    Effect.gen(function* () {
      const url = yield* Config.Redacted("PG_MIGRATION_URL");

      return yield* seed.pipe(
        Effect.catchTag("SchemaError", () =>
          fail(
            "Yard publication schema validation failed. Verify the capture and stored projection before retrying.",
          ),
        ),
        Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      );
    }),
  ),
);
