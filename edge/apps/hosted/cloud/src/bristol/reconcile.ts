import { PublishedVehicle, VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectSearchRows, refreshDefaultCount } from "../search/publish.ts";
import {
  Departure,
  planBristolChanges,
  StoredVehicle,
  type ClosedBristol,
} from "./inventory-changes.ts";

class RejectedPublication extends Schema.TaggedError<RejectedPublication>()("RejectedPublication", {
  message: Schema.String,
}) {}

const bad = (message: string) => new RejectedPublication({ message });

export function reconcileBristolInventory(closed: ClosedBristol, commitClaimMs: number) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    if (Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
      return yield* bad(
        "Bristol reconciliation requires the caller's locked publication transaction.",
      );
    const [yard] = closed.yards;
    const observed = new Set(closed.observedVins);

    if (
      !Number.isSafeInteger(commitClaimMs) ||
      commitClaimMs < 0 ||
      closed.yards.length !== 1 ||
      !yard ||
      yard.source !== "alshned" ||
      yard.code !== "bristol" ||
      closed.vehicles.length === 0 ||
      observed.size !== closed.observedVins.length ||
      new Set(closed.vehicles.map((v) => v.vin)).size !== closed.vehicles.length ||
      closed.vehicles.some(
        (v) => v.source !== yard.source || v.locationCode !== yard.code || !observed.has(v.vin),
      )
    )
      return yield* bad(
        "Bristol publication has invalid yard, commit time or VIN membership. Recheck the closed census.",
      );

    const vins = (values: Iterable<string>) =>
      sql`SELECT jsonb_array_elements_text(${JSON.stringify([...values])}::jsonb)`;

    const [bootstrap] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ index_version: Schema.Natural, baselined: Schema.Boolean })]),
    )(
      yield* sql`SELECT index_version, EXISTS(SELECT FROM inventory.yard_arrival_baseline WHERE source='alshned' AND location_code='bristol') AS baselined FROM inventory.publication_bootstrap`,
    );

    const prior = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ vehicle: StoredVehicle })),
    )(
      yield* sql`SELECT row_to_json(v) AS vehicle FROM (
        SELECT vin FROM inventory.vehicle WHERE source='alshned' AND location_code='bristol' UNION ${vins(observed)}
      ) candidates(vin) JOIN inventory.vehicle v USING(vin)`,
    );

    const existing = prior.map((row) => row.vehicle);

    if (
      existing.some(
        (row) => row.last_seen_at > commitClaimMs || (row.missing_since_at ?? 0) > commitClaimMs,
      )
    )
      return yield* bad(
        "A newer observation already owns part of this census. Reconcile the commit claim before publishing.",
      );

    const patterns = new Set(
      closed.vehicles.flatMap((v) => {
        const key = PublishedVehicle.pattern(v.vin, v.year);

        return key ? [key] : [];
      }),
    );

    const cache = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ pattern: Schema.String, data: Schema.NullOr(VinDecode) })),
    )(
      yield* sql`SELECT pattern,data FROM inventory.vin_decode_cache WHERE pattern IN (${vins(patterns)})`,
    );

    const recentDepartures = yield* Schema.decodeUnknownEffect(Schema.Array(Departure))(
      yield* sql`SELECT DISTINCT ON(vin) vin, first_seen_at::double precision AS first_seen_at, first_sighting FROM inventory.vehicle_departure
        WHERE source='alshned' AND location_code='bristol' AND departed_at >= ${commitClaimMs - 30 * 86400000} AND vin IN (${vins(observed)})
        ORDER BY vin,departed_at DESC`,
    );

    const change = planBristolChanges(closed, commitClaimMs, {
      existing,
      recentDepartures,
      indexVersion: bootstrap.index_version,
      baselined: bootstrap.baselined,
      decodes: new Map(cache.map((row) => [row.pattern, row.data])),
    });

    const previousYard =
      yield* sql`SELECT FROM inventory.yard WHERE source='alshned' AND code='bristol' AND (name,city,operator) IS DISTINCT FROM (${yard.name},${yard.city},${yard.operator})`;

    yield* sql`INSERT INTO inventory.yard(source,code,name,operator,address,city,state,postal_code,lat,lng,website_url,phone,email,updated_at)
      VALUES(${yard.source},${yard.code},${yard.name},${yard.operator},${yard.address},${yard.city},${yard.state},${yard.postalCode},${yard.lat},${yard.lng},${yard.websiteUrl},${yard.phone},${yard.email},${commitClaimMs})
      ON CONFLICT(source,code) DO UPDATE SET (name,operator,address,city,state,postal_code,lat,lng,website_url,phone,email,updated_at)=
        (excluded.name,excluded.operator,excluded.address,excluded.city,excluded.state,excluded.postal_code,excluded.lat,excluded.lng,excluded.website_url,excluded.phone,excluded.email,excluded.updated_at)`;
    const first = change.upserts[0];

    if (first) {
      const fields = Object.keys(first)
        .filter((k) => k !== "vin")
        .map((k) => sql`${sql(k)}=excluded.${sql(k)}`);

      yield* sql`INSERT INTO inventory.vehicle SELECT * FROM jsonb_populate_recordset(NULL::inventory.vehicle,${JSON.stringify(change.upserts)}::jsonb)
        ON CONFLICT(vin) DO UPDATE SET ${sql.csv(fields)}`;
    }

    yield* sql`UPDATE inventory.vehicle SET last_seen_at=${commitClaimMs}, missing_since_at=NULL, missing_run_count=0 WHERE vin IN (${vins(change.heartbeat)})`;
    yield* sql`DELETE FROM inventory.vehicle_departure d USING inventory.vehicle v WHERE d.vin=v.vin AND d.first_seen_at=v.first_seen_at AND v.missing_since_at IS NULL AND v.vin IN (${vins(change.withdrawals)})`;
    yield* sql`UPDATE inventory.vehicle SET missing_since_at=coalesce(missing_since_at,${commitClaimMs}), missing_run_count=coalesce(missing_run_count,0)+1 WHERE vin IN (${vins(change.missing)})`;
    // Materialize the hourly departure backstop in the same publication as its first missing mark.
    yield* sql`INSERT INTO inventory.vehicle_departure(vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,departed_at,recorded_at)
      SELECT vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,missing_since_at,${commitClaimMs}
      FROM inventory.vehicle WHERE vin IN (${vins([...change.missing, ...change.deleted])}) ON CONFLICT(vin,departed_at) DO NOTHING`;
    yield* sql`DELETE FROM inventory.vehicle_departure d USING inventory.vehicle v WHERE (d.vin,d.source,d.location_code,d.first_seen_at)=(v.vin,v.source,v.location_code,v.first_seen_at) AND v.vin IN (${vins(change.retiredMirrors)})`;
    yield* sql`DELETE FROM inventory.vehicle WHERE vin IN (${vins([...change.deleted, ...change.retiredMirrors])})`;
    yield* sql`INSERT INTO inventory.yard_arrival_baseline(source,location_code,established_at) SELECT 'alshned','bristol',${commitClaimMs}
      WHERE EXISTS(SELECT FROM inventory.vehicle WHERE source='alshned' AND location_code='bristol') ON CONFLICT DO NOTHING`;

    if (previousYard.length)
      for (const row of existing)
        if (row.source === "alshned" && row.location_code === "bristol")
          change.changed.add(row.vin);
    const changed = vins(change.changed);
    yield* sql`DELETE FROM search.vehicle WHERE vin IN (${changed})`;

    const projected = yield* projectSearchRows(
      sql`(${changed}) AS c(vin) JOIN inventory.vehicle v ON c.vin=v.vin`,
    );

    const affected = new Map<string, { source: string; code: string }>();

    for (const row of [...existing, ...change.upserts]) {
      if (change.changed.has(row.vin))
        affected.set(JSON.stringify([row.source, row.location_code]), {
          source: row.source,
          code: row.location_code,
        });
    }

    const yards = sql`jsonb_to_recordset(${JSON.stringify([...affected.values()])}::jsonb) AS y(source text,code text)`;
    yield* sql`DELETE FROM search.facet_count f USING ${yards} WHERE (f.source,f.location_code)=(y.source,y.code)`;
    yield* sql`INSERT INTO search.facet_count(source,location_code,service,make,make_aliases,year,color,vehicles)
      SELECT s.source,s.location_code,service,make,make_aliases,year,color,count(*) FROM search.vehicle s JOIN ${yards} ON (s.source,s.location_code)=(y.source,y.code)
      GROUP BY s.source,s.location_code,service,make,make_aliases,year,color`;

    if (projected !== change.changed.size - change.deleted.length - change.retiredMirrors.length)
      return yield* bad(
        "A changed Bristol vehicle has no search projection. The transaction will roll back.",
      );

    const mismatch = yield* sql`SELECT FROM ${yards}
      WHERE (SELECT count(*) FROM inventory.vehicle v WHERE (v.source,v.location_code)=(y.source,y.code)) <>
            (SELECT coalesce(sum(f.vehicles),0) FROM search.facet_count f WHERE (f.source,f.location_code)=(y.source,y.code)) LIMIT 1`;

    if (mismatch.length)
      return yield* bad(
        "An affected yard's inventory and search facet totals disagree. The transaction will roll back.",
      );

    // The affected yards passed their own reconciliation. An unrelated facet
    // discrepancy keeps the exact count fallback until a full rebuild.
    if (!(yield* refreshDefaultCount))
      yield* Effect.logWarning(
        "Default guest counts will scan search vehicles because source and service facet totals disagree.",
      );

    return {
      upserted: change.upserts.length,
      restored: change.restored.length,
      markedMissing: change.missing.length,
      deleted: change.deleted.length,
      retiredMirrors: change.retiredMirrors.length,
      projected,
    };
  });
}
