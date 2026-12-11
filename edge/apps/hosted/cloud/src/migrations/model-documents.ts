import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createModelDocuments = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.model_publication (
    singleton boolean PRIMARY KEY REFERENCES inventory.car_sitemap(singleton) CHECK (singleton),
    captured_at bigint NOT NULL CHECK (captured_at >= 0),
    page_count integer NOT NULL CHECK (page_count > 0),
    routes jsonb NOT NULL CHECK (jsonb_typeof(routes)='object')
  )`;
  yield* sql`CREATE TABLE inventory.model_document (
    singleton boolean NOT NULL DEFAULT true REFERENCES inventory.model_publication(singleton) CHECK (singleton),
    position integer PRIMARY KEY CHECK (position >= 0),
    document jsonb NOT NULL CHECK (jsonb_typeof(document)='object'),
    make_slug text GENERATED ALWAYS AS (document #>> '{make,slug}') STORED NOT NULL,
    model_slug text GENERATED ALWAYS AS (document #>> '{model,slug}') STORED NOT NULL,
    UNIQUE (make_slug,model_slug)
  )`;
  yield* sql`INSERT INTO inventory.model_publication
    SELECT singleton,(model_catalog->>'capturedAt')::bigint,jsonb_array_length(model_catalog->'pages'),model_catalog->'routes'
    FROM inventory.car_sitemap WHERE model_catalog IS NOT NULL`;
  yield* sql`INSERT INTO inventory.model_document(position,document)
    SELECT ordinal-1,page FROM inventory.car_sitemap
    CROSS JOIN LATERAL jsonb_array_elements(model_catalog->'pages') WITH ORDINALITY AS pages(page,ordinal)
    WHERE model_catalog IS NOT NULL`;
});
