import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Every source publication rebuilds the yard directory from the number of live cars
// per yard, make and model. Triggers keep those numbers, so it no longer groups the
// whole inventory twice.
export const createLiveModelCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE inventory.live_model_count (
    source text NOT NULL, location_code text NOT NULL, make text NOT NULL, model text NOT NULL,
    vehicles integer NOT NULL,
    PRIMARY KEY (source, location_code, make, model)
  )`;

  const live = (rows: string, sign: 1 | -1) =>
    sql.literal(
      `SELECT source, location_code, make, model, ${sign} AS n FROM ${rows} WHERE missing_since_at IS NULL`,
    );

  // Most updates only record that a car was seen again. HAVING drops those, so
  // they write nothing here.
  const apply = (changes: ReturnType<typeof live>) => sql`
    INSERT INTO inventory.live_model_count AS c (source, location_code, make, model, vehicles)
      SELECT source, location_code, make, model, sum(n)::int FROM (${changes}) changes
      GROUP BY source, location_code, make, model HAVING sum(n) <> 0
      ON CONFLICT (source, location_code, make, model)
      DO UPDATE SET vehicles = c.vehicles + excluded.vehicles;`;

  yield* sql`CREATE FUNCTION inventory.count_live_models() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN ${apply(live("added", 1))}
      ELSIF TG_OP = 'DELETE' THEN ${apply(live("removed", -1))}
      ELSIF TG_OP = 'UPDATE' THEN
        ${apply(sql`${live("added", 1)} UNION ALL ${live("removed", -1)}`)}
      ELSE DELETE FROM inventory.live_model_count;
      END IF;
      RETURN NULL;
    END $$`;

  // Creating the first trigger blocks writers until this transaction commits, so the
  // backfill counts exactly the rows the triggers have not seen.
  yield* sql`CREATE TRIGGER live_models_inserted AFTER INSERT ON inventory.vehicle
    REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models()`;
  yield* sql`CREATE TRIGGER live_models_updated AFTER UPDATE ON inventory.vehicle
    REFERENCING OLD TABLE AS removed NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models()`;
  yield* sql`CREATE TRIGGER live_models_deleted AFTER DELETE ON inventory.vehicle
    REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models()`;
  yield* sql`CREATE TRIGGER live_models_truncated AFTER TRUNCATE ON inventory.vehicle
    FOR EACH STATEMENT EXECUTE FUNCTION inventory.count_live_models()`;

  yield* sql`${apply(live("inventory.vehicle", 1))}`;
  yield* sql`ANALYZE inventory.live_model_count`;
});
