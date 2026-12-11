import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const addModelCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE inventory.car_sitemap ADD COLUMN model_catalog jsonb
    CHECK (model_catalog IS NULL OR (
      jsonb_typeof(model_catalog)='object' AND model_catalog ?& ARRAY['pages','routes','capturedAt']
      AND jsonb_typeof(model_catalog->'pages')='array' AND jsonb_array_length(model_catalog->'pages')>0
      AND jsonb_typeof(model_catalog->'routes')='object'))`;
});
