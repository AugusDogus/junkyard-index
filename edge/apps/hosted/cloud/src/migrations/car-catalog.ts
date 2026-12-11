import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createCarCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Members and the accepted-publication date change together in one row.
  yield* sql`CREATE TABLE inventory.car_sitemap (
    singleton boolean PRIMARY KEY CHECK (singleton),
    paths text[] NOT NULL CHECK (array_position(paths, NULL) IS NULL),
    last_published_at bigint CHECK (last_published_at >= 0),
    captured_at bigint NOT NULL CHECK (captured_at >= 0),
    projection_sequence bigint NOT NULL CHECK (projection_sequence >= 0),
    capture_sha256 text NOT NULL CHECK (capture_sha256 ~ '^[0-9a-f]{64}$'),
    CHECK (last_published_at <= captured_at)
  )`;
});

export const addMakeBoard = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE inventory.car_sitemap ADD COLUMN make_board jsonb
    CHECK (make_board IS NULL OR jsonb_typeof(make_board) = 'array')`;
});

export const addMakeCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE inventory.car_sitemap ADD COLUMN make_catalog jsonb
    CHECK (make_catalog IS NULL OR (jsonb_typeof(make_catalog)='object'
      AND make_catalog ?& ARRAY['pages','routes'] AND jsonb_typeof(make_catalog->'pages')='array'
      AND jsonb_typeof(make_catalog->'routes')='object'))`;
});
