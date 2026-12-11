import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectSearchRows, publishFacetCounts } from "../search/publish.ts";
import { InventorySeedError } from "./snapshot.ts";

const mergeRows = (table: "yard" | "vehicle") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const keys = table === "yard" ? ["source", "code"] : ["vin"];

    const columns = yield* Schema.decodeUnknownEffect(
      Schema.NonEmptyArray(Schema.Struct({ name: Schema.String })),
    )(
      yield* sql`SELECT attname AS name FROM pg_attribute WHERE attrelid=${"inventory." + table}::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
    );

    const fields = columns.flatMap(({ name }) =>
      keys.includes(name) ? [] : [sql`${sql(name)}=EXCLUDED.${sql(name)}`],
    );

    const target = sql`inventory.${sql(table)}`;
    const incoming = sql`pg_temp.${sql("incoming_" + table)}`;
    const keyList = table === "yard" ? sql`source,code` : sql`vin`;
    // Skip unchanged rows before ON CONFLICT takes row locks.
    yield* sql`INSERT INTO ${target}
    SELECT n.* FROM ${incoming} n LEFT JOIN ${target} old USING (${keyList})
    WHERE n IS DISTINCT FROM old
    ON CONFLICT (${keyList}) DO UPDATE SET ${sql.csv(fields)}`;
  });

export const applySnapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Ignore the crawler's last-seen heartbeat. Every other changed vehicle is
  // reprojected, as is any vehicle whose yard display metadata changed.
  yield* sql`CREATE TEMP TABLE changed_cards (vin text COLLATE "C" PRIMARY KEY) ON COMMIT DROP`;
  yield* sql`INSERT INTO changed_cards
    SELECT n.vin FROM incoming_vehicle n LEFT JOIN inventory.vehicle v USING(vin)
    WHERE v.vin IS NULL OR CASE WHEN n IS DISTINCT FROM v
      THEN (to_jsonb(n)-'last_seen_at') IS DISTINCT FROM (to_jsonb(v)-'last_seen_at') ELSE false END
    UNION
    SELECT n.vin FROM incoming_yard y JOIN incoming_vehicle n ON (n.source,n.location_code)=(y.source,y.code)
    LEFT JOIN inventory.yard previous ON (previous.source,previous.code)=(y.source,y.code)
    WHERE (y.name,y.city,y.operator) IS DISTINCT FROM (previous.name,previous.city,previous.operator)`;
  yield* sql`ANALYZE changed_cards`;
  yield* mergeRows("yard");
  yield* mergeRows("vehicle");
  // Removed VINs cascade to their search cards. Moved VINs and changed yard
  // names need a new card, including its destination yard foreign key.
  yield* sql`DELETE FROM inventory.vehicle v WHERE NOT EXISTS (SELECT FROM incoming_vehicle n WHERE n.vin=v.vin)`;
  yield* sql`DELETE FROM search.vehicle s USING changed_cards c WHERE s.vin=c.vin`;

  const projected = yield* projectSearchRows(
    sql`pg_temp.changed_cards c JOIN inventory.vehicle v ON c.vin=v.vin`,
  );

  yield* sql`DELETE FROM search.facet_count`;
  const receipt = yield* publishFacetCounts;
  yield* sql`DELETE FROM inventory.yard y WHERE NOT EXISTS (SELECT FROM incoming_yard n WHERE (n.source,n.code)=(y.source,y.code))`;

  if (receipt.inventory !== receipt.indexed || receipt.indexed !== receipt.counted)
    return yield* new InventorySeedError({
      message:
        "Inventory, search cards and facet totals disagree after reconciliation. The transaction will roll back.",
    });

  return { ...receipt, projected };
});
