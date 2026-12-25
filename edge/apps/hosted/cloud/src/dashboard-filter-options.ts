import { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleSpecs } from "@junkyard-index/inventory/vehicle-specs";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const dashboardFilterOptions = Effect.fnUntraced(function* (
  hiddenSources: readonly IngestionSource[],
) {
  const sql = yield* SqlClient.SqlClient;
  // Legacy dropdown inventory omits retired providers as well as temporarily hidden ones.
  const unlisted = [...new Set([...hiddenSources, "upullitne", "brandywine"])];
  const visible = sql`source NOT IN ${sql.in(unlisted)}`;
  const labels = Schema.Array(Schema.NonEmptyString);

  // A yard's vehicles share its state, so one live vehicle per yard is enough.
  const [options] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ makes: labels, colors: labels, states: labels, yards: labels })]),
  )(
    yield* sql`WITH facets AS MATERIALIZED (
      SELECT DISTINCT make,color FROM search.facet_count WHERE ${visible}
    ) SELECT
      ARRAY(SELECT DISTINCT make COLLATE "C" FROM facets WHERE make <> '' ORDER BY 1) AS makes,
      ARRAY(SELECT DISTINCT color COLLATE "C" FROM facets WHERE color <> '' ORDER BY 1) AS colors,
      ARRAY(SELECT DISTINCT live.state COLLATE "C" FROM inventory.yard CROSS JOIN LATERAL (
        SELECT state FROM inventory.vehicle AS v
        WHERE (v.source,v.location_code)=(yard.source,yard.code) AND missing_since_at IS NULL LIMIT 1
      ) live WHERE ${visible} AND live.state <> '' ORDER BY 1) AS states,
      ARRAY(SELECT DISTINCT (context #>> '{yard,name}') COLLATE "C" FROM inventory.current_yard_context WHERE ${visible} AND context #>> '{yard,name}' <> '' ORDER BY 1) AS yards`,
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
