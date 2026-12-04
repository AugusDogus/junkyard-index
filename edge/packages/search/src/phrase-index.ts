import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const phraseFields = (sql: SqlClient.SqlClient) =>
  sql`ARRAY[make, card->>'model', card->>'sourceModel', year::text, color, search_vin] || make_aliases`;

export const indexGuestPhraseFields = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Each array element is tokenized separately, including VINs and folded aliases.
  // For text[] the JSON conversion depends only on the strings in the input.
  yield* sql`CREATE FUNCTION search.phrase_document(fields text[]) RETURNS tsvector
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN strip(to_tsvector('pg_catalog.simple', to_jsonb(fields)))`;

  yield* sql`CREATE INDEX guest_phrase_lexemes ON search.vehicle
    USING gin (search.phrase_document(${phraseFields(sql)}))`;
  yield* sql`ANALYZE search.vehicle`;
});
