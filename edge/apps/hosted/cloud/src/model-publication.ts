import type { ModelDetail } from "@junkyard-index/inventory/model-detail";
import type { ModelRoutes } from "@junkyard-index/inventory/model-route";
import { Effect, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { DirectoryPublicationFailed } from "./verified-directory-yards.ts";

const fail = (message: string) => new DirectoryPublicationFailed({ message });

/** The caller holds the car sitemap publication lock and owns the transaction. */
export const publishModelDocuments = Effect.fnUntraced(function* (
  capturedAt: number,
  pages: readonly (typeof ModelDetail.Type)[],
  routes: typeof ModelRoutes.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const routeJson = JSON.stringify(routes);

  const [prior] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ at: Schema.Int, sameMetadata: Schema.Boolean })),
  )(
    yield* sql`SELECT captured_at::float8 AS at,
      (routes=${routeJson}::jsonb AND page_count=${pages.length}) AS "sameMetadata"
      FROM inventory.model_publication WHERE singleton`,
  );

  if (prior && (prior.at > capturedAt || (prior.at === capturedAt && !prior.sameMetadata)))
    return yield* fail(
      "Model catalog conflicts with the stored publication. Verify the capture date and routes.",
    );

  yield* sql`CREATE TEMP TABLE incoming_model_document(position integer PRIMARY KEY, document jsonb NOT NULL) ON COMMIT DROP`;

  for (let offset = 0; offset < pages.length; offset += 16) {
    const batch = JSON.stringify(pages.slice(offset, offset + 16));
    yield* sql`INSERT INTO incoming_model_document
      SELECT ${offset}::int+ordinal-1,document FROM jsonb_array_elements(${batch}::jsonb)
      WITH ORDINALITY AS batch(document,ordinal)`;
  }

  if (prior?.at === capturedAt) {
    const [proof] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ identical: Schema.Boolean })]),
    )(
      yield* sql`SELECT NOT EXISTS (
        SELECT FROM incoming_model_document i FULL JOIN inventory.model_document d USING (position)
        WHERE i.document IS DISTINCT FROM d.document
      ) AS identical`,
    );

    if (!proof.identical)
      return yield* fail(
        "Model documents disagree at the same publication time. Verify the inventory snapshot before retrying.",
      );

    return;
  }

  yield* sql`INSERT INTO inventory.model_publication(singleton,captured_at,page_count,routes)
    VALUES (true,${capturedAt},${pages.length},${routeJson}::jsonb)
    ON CONFLICT(singleton) DO UPDATE SET captured_at=EXCLUDED.captured_at,
      page_count=EXCLUDED.page_count,routes=EXCLUDED.routes`;
  yield* sql`DELETE FROM inventory.model_document`;
  yield* sql`INSERT INTO inventory.model_document(position,document)
    SELECT position,document FROM incoming_model_document`;
});

/** Read within the same repeatable-read snapshot as the site's make and yard catalogs. */
export const readModelBuildInput = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [receipt] = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        capturedAt: Schema.Int,
        count: Schema.Int,
        routes: Schema.NonEmptyString,
      }),
    ),
  )(
    yield* sql`SELECT captured_at::float8 AS "capturedAt",page_count AS count,routes::text AS routes
    FROM inventory.model_publication WHERE singleton`,
  );

  if (!receipt)
    return yield* fail(
      "Model documents have no publication. Run seed:model-pages with the verified yard directory before building the site.",
    );

  const pages: string[] = [];
  const row = Schema.Struct({ position: Schema.Int, document: Schema.NonEmptyString });
  const documents = sql`SELECT position, document::text AS document FROM inventory.model_document ORDER BY position`;

  yield* Stream.runForEachArray(documents.stream, (batch) =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(row))(batch);

      for (const item of decoded) {
        if (item.position !== pages.length)
          return yield* fail(
            "Model page positions are incomplete. Verify the publication before building the site.",
          );
        pages.push(item.document);
      }
    }),
  );

  if (pages.length !== receipt.count)
    return yield* fail(
      "The model document count differs from its publication. Verify the catalog before building the site.",
    );

  return `{"capturedAt":${receipt.capturedAt},"routes":${receipt.routes},"pages":[${pages.join(",")}]}`;
});
