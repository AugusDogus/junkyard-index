import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createNativeYardDirectory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.native_yard_directory (
    singleton boolean PRIMARY KEY CHECK (singleton) REFERENCES inventory.yard_page_publication(singleton),
    inputs jsonb NOT NULL CHECK (jsonb_typeof(inputs)='array'),
    committed_at bigint CHECK (committed_at>=0),
    taxonomy jsonb CHECK (jsonb_typeof(taxonomy)='array'),
    catalog jsonb CHECK (jsonb_typeof(catalog)='object' AND catalog ?& ARRAY['hubs','makes','chains','legacyPypPaths']),
    CHECK ((committed_at IS NULL) = (taxonomy IS NULL) AND (committed_at IS NULL) = (catalog IS NULL))
  )`;
  yield* sql`CREATE TABLE inventory.native_yard_context (
    path text PRIMARY KEY, source text NOT NULL, code text NOT NULL, UNIQUE(source,code),
    publication boolean NOT NULL DEFAULT true REFERENCES inventory.native_yard_directory(singleton),
    context jsonb NOT NULL CHECK (jsonb_typeof(context)='object' AND context ? 'yard'
      AND context #>> '{yard,path,href}' IS NOT DISTINCT FROM path
      AND context #>> '{yard,source}' IS NOT DISTINCT FROM source
      AND context #>> '{yard,code}' IS NOT DISTINCT FROM code)
  )`;
  yield* sql`CREATE VIEW inventory.current_yard_context AS
    SELECT path, source, code, context FROM inventory.native_yard_context
    UNION ALL SELECT path, source, code, context FROM inventory.yard_page_context
    WHERE NOT EXISTS(SELECT FROM inventory.native_yard_directory WHERE committed_at IS NOT NULL)`;
  yield* sql`CREATE VIEW inventory.current_yard_taxonomy AS
    SELECT coalesce(n.taxonomy,p.taxonomy) AS taxonomy
    FROM inventory.yard_page_publication p LEFT JOIN inventory.native_yard_directory n USING(singleton)`;
  yield* sql`CREATE VIEW inventory.current_directory_sitemap AS
    SELECT k.kind, n.catalog -> k.kind AS entries,
      CASE WHEN k.kind='hubs' THEN n.catalog->'legacyPypPaths' END AS legacy_pyp_paths
    FROM inventory.native_yard_directory n CROSS JOIN (VALUES ('hubs'),('makes'),('chains')) k(kind)
    WHERE n.committed_at IS NOT NULL
    UNION ALL SELECT kind,entries,legacy_pyp_paths FROM inventory.directory_sitemap
    WHERE NOT EXISTS(SELECT FROM inventory.native_yard_directory WHERE committed_at IS NOT NULL)`;
});
