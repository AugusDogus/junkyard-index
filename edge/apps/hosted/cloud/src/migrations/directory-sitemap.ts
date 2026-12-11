import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createDirectorySitemaps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.directory_sitemap (
    kind text PRIMARY KEY CHECK (kind IN ('hubs','chains','makes')),
    entries jsonb NOT NULL CHECK (jsonb_typeof(entries)='array'),
    projection_sequence bigint NOT NULL CHECK (projection_sequence >= 0),
    captured_at bigint NOT NULL CHECK (captured_at >= 0),
    capture_sha256 text NOT NULL CHECK (capture_sha256 ~ '^[0-9a-f]{64}$')
  )`;
});

export const addLegacyInventoryPaths = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE inventory.directory_sitemap ADD COLUMN legacy_pyp_paths jsonb
    CHECK (legacy_pyp_paths IS NULL OR (kind='hubs' AND jsonb_typeof(legacy_pyp_paths)='object'))`;
});

export const addChainPages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE inventory.directory_sitemap ADD COLUMN chain_pages jsonb
    CHECK (chain_pages IS NULL OR (kind='chains' AND jsonb_typeof(chain_pages)='array'))`;
});

export const addRegionPages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE inventory.directory_sitemap ADD COLUMN region_pages jsonb
    CHECK (region_pages IS NULL OR (kind='hubs' AND jsonb_typeof(region_pages)='object'))`;
});
