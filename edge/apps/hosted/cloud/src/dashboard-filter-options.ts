import { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleSpecs } from "@junkyard-index/inventory/vehicle-specs";
import type { HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const dashboardFilterOptions = Effect.fnUntraced(function* (
  hiddenSources: readonly IngestionSource[],
  hiddenYards: readonly HiddenYardRef[] = [],
) {
  const sql = yield* SqlClient.SqlClient;
  // Omit retired, temporarily hidden, and not-yet-activated sources from paid filter options.
  const unlisted = [...new Set([...hiddenSources, "upullitne", "brandywine", "thoroldauto"])];

  const yardExclusion = (codeColumn: "location_code" | "code") => {
    const clauses = [sql`source NOT IN ${sql.in(unlisted)}`];

    for (const yard of hiddenYards) {
      clauses.push(sql`NOT (source = ${yard.source} AND ${sql(codeColumn)} = ${yard.code})`);
    }

    return sql.and(clauses);
  };

  const visibleByLocation = yardExclusion("location_code");
  const visibleByCode = yardExclusion("code");
  const labels = Schema.Array(Schema.NonEmptyString);

  // Jumps from one value to the next along the column's index, instead of reading every car. Then
  // each value needs one car at a yard the buyer can see.
  const valuesOf = (name: "make" | "color") => {
    const column = sql(name);

    return sql`ARRAY(
      WITH RECURSIVE found AS (
        SELECT min(${column}) AS value FROM search.vehicle
        UNION ALL SELECT (SELECT min(${column}) FROM search.vehicle WHERE ${column} > found.value)
          FROM found WHERE found.value IS NOT NULL
      )
      SELECT value COLLATE "C" FROM found WHERE value <> '' AND EXISTS (
        SELECT FROM search.vehicle WHERE ${column} = found.value AND ${visibleByLocation}
      ) ORDER BY 1)`;
  };

  const [options] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ makes: labels, colors: labels, states: labels, yards: labels })]),
  )(
    yield* sql`SELECT
      ${valuesOf("make")} AS makes,
      ${valuesOf("color")} AS colors,
      ARRAY(SELECT DISTINCT state COLLATE "C" FROM inventory.vehicle WHERE missing_since_at IS NULL AND ${visibleByLocation} AND state <> '' ORDER BY 1) AS states,
      ARRAY(SELECT DISTINCT (context #>> '{yard,name}') COLLATE "C" FROM inventory.native_yard_context WHERE ${visibleByCode} AND context #>> '{yard,name}' <> '' ORDER BY 1) AS yards`,
  );

  return {
    ...options,
    sources: IngestionSource.literals.filter((source) => !unlisted.includes(source)),
    drivetrains: [...VehicleSpecs.drivetrains],
    transmissions: [...VehicleSpecs.transmissions],
    engines: [...VehicleSpecs.engineSpecs],
    trims: [...VehicleSpecs.popularTrims],
  };
});
