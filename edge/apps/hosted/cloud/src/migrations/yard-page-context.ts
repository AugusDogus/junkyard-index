import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createYardPageContexts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.yard_page_publication (
    singleton boolean PRIMARY KEY CHECK (singleton),
    context_sha256 text NOT NULL CHECK (context_sha256 ~ '^[0-9a-f]{64}$'),
    facts_sha256 text NOT NULL CHECK (facts_sha256 ~ '^[0-9a-f]{64}$'),
    captured_at bigint NOT NULL CHECK (captured_at >= 0),
    pages integer NOT NULL CHECK (pages > 0),
    taxonomy jsonb NOT NULL CHECK (jsonb_typeof(taxonomy) = 'array' AND jsonb_array_length(taxonomy) > 0)
  )`;
  yield* sql`CREATE TABLE inventory.yard_page_context (
    path text PRIMARY KEY CHECK (path ~ '^/junkyards/[a-z0-9-]+/[a-z0-9-]+$'),
    source text NOT NULL, code text NOT NULL, UNIQUE(source,code),
    publication boolean NOT NULL DEFAULT true REFERENCES inventory.yard_page_publication(singleton),
    context jsonb NOT NULL CHECK (jsonb_typeof(context)='object' AND context ? 'yard'
      AND context #>> '{yard,path,href}' IS NOT DISTINCT FROM path
      AND context #>> '{yard,source}' IS NOT DISTINCT FROM source
      AND context #>> '{yard,code}' IS NOT DISTINCT FROM code)
  )`;
});
