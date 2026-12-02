import { PublishedVehicle, VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectSearchRows } from "../search/publish.ts";
import { StoredVehicle } from "./changes.ts";
import { refreshYardFacets } from "./reconcile-yard.ts";
import { conflict } from "./source-policy.ts";
import type { VinTaxonomyCapture } from "./vin-taxonomy-capture.ts";

export const refreshVinTaxonomy = Effect.fnUntraced(function* (capture: VinTaxonomyCapture) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Match the order used by ordinary census publication.
      yield* sql`LOCK TABLE inventory.publication_bootstrap,inventory.vin_decode_cache,inventory.vehicle,
      search.vehicle,search.facet_count IN SHARE ROW EXCLUSIVE MODE`;

      const [bootstrap] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ index_version: Schema.Natural })]),
      )(yield* sql`SELECT index_version FROM inventory.publication_bootstrap`);

      const cached = sql`jsonb_to_recordset(${JSON.stringify(capture.cache)}::jsonb)
      AS c(pattern text,updated_at bigint,data jsonb)`;

      const disagree =
        yield* sql`SELECT 1 FROM inventory.vin_decode_cache old JOIN ${cached} USING(pattern)
      WHERE old.updated_at=c.updated_at AND old.data IS NOT NULL AND old.data<>c.data LIMIT 1`;

      if (disagree.length)
        return yield* conflict("VIN taxonomy cache has conflicting decodes at the same timestamp.");

      const imported =
        yield* sql`INSERT INTO inventory.vin_decode_cache AS old(pattern,data,updated_at)
      SELECT c.pattern,c.data,c.updated_at FROM ${cached}
      ON CONFLICT(pattern) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at,retry_after=NULL
      WHERE old.data IS NULL OR old.updated_at<excluded.updated_at RETURNING pattern`;

      const desired = sql`jsonb_to_recordset(${JSON.stringify(capture.targets)}::jsonb) AS t(vin text,year integer,pattern text)`;

      const rows = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({ vehicle: StoredVehicle, pattern: Schema.String, decode: VinDecode }),
        ),
      )(
        yield* sql`SELECT row_to_json(v) AS vehicle,t.pattern,c.data AS decode
      FROM ${desired} JOIN inventory.vehicle v ON (v.vin,v.year)=(t.vin,t.year)
      JOIN inventory.vin_decode_cache c ON c.pattern=t.pattern
      WHERE v.source=${capture.source} AND c.data IS NOT NULL`,
      );

      const yards = new Set<string>();
      const changes = [];
      const indexVersion = Math.min(bootstrap.index_version, capture.indexVersion);

      for (const { vehicle: row, pattern, decode } of rows) {
        if (decode.year !== row.year || !decode.make.trim() || !decode.model.trim())
          return yield* conflict(
            "Stored VIN taxonomy decode has an invalid identity. The transaction will roll back.",
          );

        const next = PublishedVehicle.resolve(
          {
            ...row,
            sourceMake: row.source_make,
            sourceModel: row.source_model,
            locationName: row.location_name,
            locationCity: row.location_city,
            detailsUrl: row.details_url,
          },
          {
            indexVersion,
            storedSourceMake: row.source_make,
            decodes: new Map([[pattern, decode]]),
          },
        );

        if (
          next.make === row.make &&
          next.model === row.model &&
          next.trim === row.trim &&
          next.sourceMake === row.source_make &&
          next.sourceModel === row.source_model
        )
          continue;

        changes.push({
          vin: row.vin,
          make: next.make,
          model: next.model,
          trim: next.trim,
          source_make: next.sourceMake,
          source_model: next.sourceModel,
        });
        yards.add(row.location_code);
      }

      if (changes.length) {
        const candidates = sql`jsonb_to_recordset(${JSON.stringify(changes)}::jsonb)
        AS c(vin text,make text,model text,trim text,source_make text,source_model text)`;

        yield* sql`UPDATE inventory.vehicle v SET
        (make,model,source_make,source_model,trim)=(c.make,c.model,c.source_make,c.source_model,c.trim)
        FROM ${candidates} WHERE v.vin=c.vin`;
        yield* sql`DELETE FROM search.vehicle s USING ${candidates} WHERE s.vin=c.vin`;

        const projected = yield* projectSearchRows(
          sql`${candidates} JOIN inventory.vehicle v ON v.vin=c.vin`,
        );

        if (projected !== changes.length)
          return yield* conflict(
            "Refreshed VIN taxonomy could not be projected. The transaction will roll back.",
          );

        yield* refreshYardFacets([...yards].map((code) => ({ source: capture.source, code })));
      }

      return {
        source: capture.source,
        cacheWritten: imported.length,
        checked: rows.length,
        changed: changes.length,
        yards: yards.size,
      };
    }),
  );
});
