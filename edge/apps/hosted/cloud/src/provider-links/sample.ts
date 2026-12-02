import { activeSources } from "@junkyard-index/inventory/source-visibility";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readHiddenSources } from "../search-visibility.ts";
import type { LinkSample } from "./check.ts";

const Pick = Schema.Struct({
  source: IngestionSource,
  vin: Schema.String,
  stockNumber: Schema.NullOr(Schema.String),
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  locationCode: Schema.String,
  locationName: Schema.String,
  detailsUrl: Schema.NullOr(Schema.String),
});

type Unlinked = Pick<LinkSample, "vin" | "locationCode" | "locationName">;

export type SourcePlan =
  | {
      source: IngestionSource;
      kind: "skipped";
      reason: "hidden" | "no_live_vehicles" | "intentionally_unlinked";
    }
  | { source: IngestionSource; kind: "checked"; samples: LinkSample[]; unlinked: Unlinked[] };

export const sampleLinks = (at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const hidden = new Set(yield* readHiddenSources(at));
    const shown = activeSources.filter((source) => !hidden.has(source));
    const day = Math.floor(at / 86_400_000);

    // Rotate yard and make independently. Each pick seeks into the partial
    // live index. Wrap to the first make only when nothing follows today's letter.
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Pick))(
      yield* sql`
    WITH yards AS (
      SELECT source,code,row_number() OVER w - 1 AS n,count(*) OVER (PARTITION BY source) AS total
      FROM inventory.yard y WHERE source IN (SELECT jsonb_array_elements_text(${JSON.stringify(shown)}::jsonb))
      AND EXISTS (SELECT 1 FROM inventory.vehicle v WHERE v.source=y.source AND v.location_code=y.code AND v.missing_since_at IS NULL)
      WINDOW w AS (PARTITION BY source ORDER BY code COLLATE "C")
    ), picks AS (
      SELECT y.*,i,chr(65+mod(${day}::int*7+i*9,26)) AS letter FROM yards y CROSS JOIN generate_series(0,2) i
      WHERE n=mod(${day}::bigint + CASE WHEN total>=3 THEN i*total/3 ELSE i END,total)
    )
    SELECT v.source,v.vin,v.stock_number AS "stockNumber",v.year,v.make,v.model,v.location_code AS "locationCode",
      v.location_name AS "locationName",v.details_url AS "detailsUrl" FROM picks p
    JOIN inventory.vehicle v ON v.vin=coalesce(
      (SELECT vin FROM inventory.vehicle WHERE source=p.source AND location_code=p.code
       AND missing_since_at IS NULL AND make COLLATE "C" >= p.letter ORDER BY make COLLATE "C",model COLLATE "C",vin LIMIT 1),
      (SELECT vin FROM inventory.vehicle WHERE source=p.source AND location_code=p.code
       AND missing_since_at IS NULL ORDER BY make COLLATE "C",model COLLATE "C",vin LIMIT 1)
    ) ORDER BY p.source,p.i`,
    );

    return activeSources.map((source): SourcePlan => {
      if (hidden.has(source)) return { source, kind: "skipped", reason: "hidden" };
      const samples: LinkSample[] = [];
      const unlinked: Unlinked[] = [];
      const vins = new Set<string>();

      for (const { detailsUrl, ...vehicle } of rows) {
        if (vehicle.source !== source || vins.has(vehicle.vin)) continue;
        vins.add(vehicle.vin);
        const destination = VehicleDestination.resolve({ source, detailsUrl });

        if (destination.kind !== "unavailable")
          samples.push({
            ...vehicle,
            destination: { kind: destination.kind, href: destination.href },
          });
        else if (
          !URL.canParse(detailsUrl?.trim() ?? "") ||
          !/^https?:\/\//i.test(detailsUrl?.trim() ?? "")
        )
          unlinked.push({
            vin: vehicle.vin,
            locationCode: vehicle.locationCode,
            locationName: vehicle.locationName,
          });
      }

      if (!vins.size) return { source, kind: "skipped", reason: "no_live_vehicles" };

      if (!samples.length && !unlinked.length)
        return { source, kind: "skipped", reason: "intentionally_unlinked" };

      return { source, kind: "checked", samples, unlinked };
    });
  });
