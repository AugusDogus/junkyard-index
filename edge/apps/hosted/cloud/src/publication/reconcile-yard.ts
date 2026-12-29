import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { PublishedVehicle, VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectSearchRows } from "../search/publish.ts";
import {
  Departure,
  planYardChanges,
  StoredVehicle,
  SyntheticDeparture,
  type YardSlice,
  type YardPublication,
} from "./changes.ts";

class RejectedPublication extends Schema.TaggedError<RejectedPublication>()("RejectedPublication", {
  message: Schema.String,
}) {}

const bad = (message: string) => new RejectedPublication({ message });

export const loadVinDecodes = Effect.fnUntraced(function* (
  vehicles: readonly { readonly vin: string; readonly year: number }[],
) {
  const patterns = [
    ...new Set(vehicles.flatMap((v) => PublishedVehicle.pattern(v.vin, v.year) ?? [])),
  ];

  if (!patterns.length) return new Map<string, typeof VinDecode.Type | null>();
  const sql = yield* SqlClient.SqlClient;

  return new Map(
    (yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ pattern: Schema.String, data: Schema.NullOr(VinDecode) })),
    )(
      yield* sql`SELECT pattern,data FROM inventory.vin_decode_cache
        WHERE pattern IN (SELECT jsonb_array_elements_text(${JSON.stringify(patterns)}::jsonb))`,
    )).map((row) => [row.pattern, row.data] as const),
  );
});

export function reconcileYardInventory(
  closed: YardSlice,
  commitClaimMs: number,
  scope: YardPublication,
  page?: {
    readonly vins: readonly string[];
    readonly baselined: boolean;
    readonly reprojectYard: boolean;
    readonly yardHasSynthetic: boolean;
    readonly plannedFamilies?: Set<string> | undefined;
    readonly approvedPromotions?: ReadonlyMap<string, typeof StoredVehicle.Type> | undefined;
  },
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    if (Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
      return yield* bad(
        "Yard reconciliation requires the caller's locked publication transaction.",
      );
    const [yard] = closed.yards;
    const observed = new Set(closed.observedVins);
    const listed = new Set(closed.vehicles.map((v) => v.vin));

    if (
      !Number.isSafeInteger(commitClaimMs) ||
      commitClaimMs < 0 ||
      closed.yards.length !== 1 ||
      (!page && !closed.vehicles.length) ||
      !yard ||
      yard.source !== scope.source ||
      yard.code !== scope.code ||
      observed.size !== closed.observedVins.length ||
      listed.size !== closed.vehicles.length ||
      closed.vehicles.some(
        (v) => v.source !== yard.source || v.locationCode !== yard.code || !observed.has(v.vin),
      ) ||
      closed.observedVins.some((vin) => VehicleKey.isSynthetic(vin) && !listed.has(vin))
    )
      return yield* bad(
        "Yard publication has invalid yard, commit time or VIN membership. Recheck the closed census.",
      );

    const vins = (values: Iterable<string>) =>
      sql`SELECT jsonb_array_elements_text(${JSON.stringify([...values])}::jsonb)`;

    const [bootstrap] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ index_version: Schema.Natural, baselined: Schema.Boolean })]),
    )(
      yield* sql`SELECT index_version, EXISTS(SELECT FROM inventory.yard_arrival_baseline WHERE source=${scope.source} AND location_code=${scope.code}) AS baselined FROM inventory.publication_bootstrap`,
    );

    const nvRange = VehicleKey.yardPrefix(scope.source, scope.code);

    const idOf = (vin: string) => {
      const p = VehicleKey.parse(vin);

      return p?.source === scope.source && p.yard === scope.code ? p.idNorm : null;
    };

    const planned = page?.plannedFamilies;
    const keep = (vin: string) => !planned?.has(idOf(vin) ?? "");

    const unplannedFamilies = [
      ...new Set(
        [...(page?.vins ?? []), ...closed.vehicles.map((v) => v.vin)].flatMap((vin) => {
          const id = idOf(vin);

          return id !== null && !planned?.has(id) ? [id] : [];
        }),
      ),
    ];

    const hasFamilies = nvRange !== null && unplannedFamilies.length > 0;

    const candidates = page
      ? hasFamilies
        ? sql`${vins(page.vins)} UNION SELECT v.vin FROM inventory.vehicle v
            JOIN (${vins(unplannedFamilies)}) AS f(id_norm) ON split_part(v.vin, ':', 4) = f.id_norm
            WHERE v.source=${scope.source} AND v.location_code=${scope.code}
              AND v.vin >= ${nvRange.start} AND v.vin < ${nvRange.end}`
        : vins(page.vins)
      : sql`SELECT vin FROM inventory.vehicle WHERE source=${scope.source} AND location_code=${scope.code} UNION ${vins(observed)}`;

    const prior = yield* Schema.decodeUnknownEffect(
      Schema.Array(
        Schema.Struct({
          vehicle: StoredVehicle,
          effective_last_seen_at: Schema.Int,
          kept_last_seen_at: Schema.NullOr(Schema.Int),
          observed_at: Schema.NullOr(Schema.Int),
        }),
      ),
    )(
      yield* sql`SELECT row_to_json(v) AS vehicle,
        (${effectiveLastSeenAtSql(sql, "v", "y")})::float8 AS effective_last_seen_at,
        v.kept_last_seen_at::float8 AS kept_last_seen_at,
        o.observed_at::float8 AS observed_at FROM (
        ${candidates}
      ) candidates(vin) JOIN inventory.vehicle v USING(vin)
      JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
      LEFT JOIN inventory.vehicle_observation o USING(vin)`,
    );

    const [priorYard] = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ last_seen_at: Schema.NullOr(Schema.Int) })),
    )(
      yield* sql`SELECT last_seen_at::float8 AS last_seen_at FROM inventory.yard
        WHERE source=${scope.source} AND code=${scope.code}`,
    );

    const activePrior = planned?.size ? prior.filter((row) => keep(row.vehicle.vin)) : prior;
    const activePriorByVin = new Map(activePrior.map((row) => [row.vehicle.vin, row]));
    const existing = activePrior.map((row) => row.vehicle);

    if (
      (priorYard?.last_seen_at ?? 0) > commitClaimMs ||
      activePrior.some(
        ({ vehicle, effective_last_seen_at, observed_at }) =>
          Math.max(effective_last_seen_at, vehicle.missing_since_at ?? 0, observed_at ?? 0) >
          commitClaimMs,
      )
    )
      return yield* bad(
        "A newer observation already owns part of this census. Reconcile the commit claim before publishing.",
      );

    const decodes = yield* loadVinDecodes(closed.vehicles);

    const recentDepartures = yield* Schema.decodeUnknownEffect(Schema.Array(Departure))(
      yield* sql`SELECT DISTINCT ON(vin) vin, first_seen_at::double precision AS first_seen_at, first_sighting FROM inventory.vehicle_departure
        WHERE source=${scope.source} AND location_code=${scope.code} AND departed_at >= ${commitClaimMs - 30 * 86400000} AND vin IN (${vins(observed)})
        ORDER BY vin,departed_at DESC`,
    );

    const syntheticDepartures = hasFamilies
      ? yield* Schema.decodeUnknownEffect(Schema.Array(SyntheticDeparture))(
          yield* sql`SELECT DISTINCT ON(d.vin) d.vin, d.year, d.make, d.available_date,
            d.first_seen_at::double precision AS first_seen_at, d.first_sighting,
            d.departed_at::double precision AS departed_at
            FROM inventory.vehicle_departure d
            JOIN (${vins(unplannedFamilies)}) AS f(id_norm) ON split_part(d.vin, ':', 4) = f.id_norm
            WHERE d.source=${scope.source} AND d.location_code=${scope.code}
              AND d.vin >= ${nvRange.start} AND d.vin < ${nvRange.end}
            ORDER BY d.vin, d.departed_at DESC`,
        )
      : [];

    const effectiveClosed = planned?.size
      ? {
          ...closed,
          vehicles: closed.vehicles.filter((v) => keep(v.vin)),
          observedVins: closed.observedVins.filter(keep),
        }
      : closed;

    const change = planYardChanges(
      effectiveClosed,
      commitClaimMs,
      {
        existing,
        recentDepartures,
        syntheticDepartures,
        approvedPromotions:
          page?.approvedPromotions ??
          (page !== undefined && !page.yardHasSynthetic ? new Map() : undefined),
        indexVersion: bootstrap.index_version,
        baselined: page?.baselined ?? bootstrap.baselined,
        decodes,
      },
      scope,
    );

    const previousYard =
      yield* sql`SELECT FROM inventory.yard WHERE source=${scope.source} AND code=${scope.code} AND (name,city,operator) IS DISTINCT FROM (${yard.name},${yard.city},${yard.operator})`;

    yield* sql`INSERT INTO inventory.yard(source,code,name,operator,address,city,state,postal_code,lat,lng,website_url,phone,email,updated_at)
      VALUES(${yard.source},${yard.code},${yard.name},${yard.operator},${yard.address},${yard.city},${yard.state},${yard.postalCode},${yard.lat},${yard.lng},${yard.websiteUrl},${yard.phone},${yard.email},${commitClaimMs})
      ON CONFLICT(source,code) DO UPDATE SET (name,operator,address,city,state,postal_code,lat,lng,website_url,phone,email,updated_at)=
        (excluded.name,excluded.operator,excluded.address,excluded.city,excluded.state,excluded.postal_code,excluded.lat,excluded.lng,excluded.website_url,excluded.phone,excluded.email,excluded.updated_at)`;
    const first = change.upserts[0];

    if (first) {
      const fields = [
        ...Object.keys(first)
          .filter((k) => k !== "vin")
          .map((k) => sql`${sql(k)}=excluded.${sql(k)}`),
        sql`kept_last_seen_at=NULL`,
      ];

      yield* sql`INSERT INTO inventory.vehicle SELECT * FROM jsonb_populate_recordset(NULL::inventory.vehicle,${JSON.stringify(change.upserts)}::jsonb)
        ON CONFLICT(vin) DO UPDATE SET ${sql.csv(fields)}`;
    }

    const promotedFrom = new Set(change.promoted.map((p) => p.from_vin));

    if (change.promoted.length) {
      const removed = vins(promotedFrom);
      const promotedSyntheticFrom = [...promotedFrom].filter(VehicleKey.isSynthetic);

      if (promotedSyntheticFrom.length)
        yield* sql`INSERT INTO inventory.vehicle_departure(vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,departed_at,recorded_at)
          SELECT vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,${commitClaimMs},${commitClaimMs}
          FROM inventory.vehicle WHERE vin IN (${vins(promotedSyntheticFrom)}) ON CONFLICT(vin,departed_at) DO NOTHING`;

      yield* sql`INSERT INTO inventory.vehicle_observation(vin,observed_at)
        SELECT p.to_vin,o.observed_at
        FROM jsonb_to_recordset(${JSON.stringify(change.promoted)}::jsonb) AS p(from_vin text,to_vin text)
        JOIN inventory.vehicle_observation o ON o.vin=p.from_vin
        ON CONFLICT(vin) DO UPDATE SET observed_at=greatest(inventory.vehicle_observation.observed_at,excluded.observed_at)`;
      yield* sql`DELETE FROM inventory.vehicle_observation WHERE vin IN (${removed})`;
      yield* sql`DELETE FROM inventory.vehicle WHERE vin IN (${removed})`;
    }

    const heartbeatWrites: string[] = [];

    for (const vin of change.heartbeat) {
      const row = activePriorByVin.get(vin);

      if (!row) {
        heartbeatWrites.push(vin);
        continue;
      }

      const sameYard =
        row.vehicle.source === scope.source && row.vehicle.location_code === scope.code;

      const live =
        row.vehicle.missing_since_at === null && (row.vehicle.missing_run_count ?? 0) === 0;

      const skippable =
        live &&
        row.kept_last_seen_at === null &&
        row.observed_at === null &&
        (sameYard || row.vehicle.last_seen_at === commitClaimMs);

      if (!skippable) heartbeatWrites.push(vin);
    }

    if (heartbeatWrites.length)
      yield* sql`UPDATE inventory.vehicle SET last_seen_at=${commitClaimMs}, kept_last_seen_at=NULL, missing_since_at=NULL, missing_run_count=0 WHERE vin IN (${vins(heartbeatWrites)})`;

    // Freeze effective last_seen_at into kept_last_seen_at BEFORE advancing yard.last_seen_at
    // so preserved cars retain the last census where they were actually observed live.
    const freezeKept: string[] = [];

    for (const vin of change.kept) {
      const row = activePriorByVin.get(vin);

      if (
        row &&
        (row.kept_last_seen_at === null || row.kept_last_seen_at < row.effective_last_seen_at)
      )
        freezeKept.push(vin);
    }

    if (freezeKept.length)
      yield* sql`UPDATE inventory.vehicle AS v
        SET kept_last_seen_at = (${effectiveLastSeenAtSql(sql, "v", "y")})
        FROM inventory.yard AS y
        WHERE (y.source, y.code) = (v.source, v.location_code)
          AND v.vin IN (${vins(freezeKept)})`;

    if (change.withdrawals.size)
      yield* sql`DELETE FROM inventory.vehicle_departure d USING inventory.vehicle v WHERE d.vin=v.vin AND d.first_seen_at=v.first_seen_at AND v.missing_since_at IS NULL AND v.vin IN (${vins(change.withdrawals)})`;

    // Freeze effective last_seen_at into v.last_seen_at BEFORE advancing yard.last_seen_at
    // so departing cars preserve the last crawl where they were present (or their kept date),
    // never tonight's departure crawl or an outdated arrival timestamp.
    if (change.missing.length)
      yield* sql`UPDATE inventory.vehicle AS v
        SET last_seen_at = (${effectiveLastSeenAtSql(sql, "v", "y")}),
            kept_last_seen_at = NULL,
            missing_since_at = coalesce(v.missing_since_at, ${commitClaimMs}),
            missing_run_count = coalesce(v.missing_run_count, 0) + 1
        FROM inventory.yard AS y
        WHERE (y.source, y.code) = (v.source, v.location_code)
          AND v.vin IN (${vins(change.missing)})`;

    // Materialize the hourly departure backstop in the same publication as its first missing mark.
    if (change.missing.length || change.deleted.length)
      yield* sql`INSERT INTO inventory.vehicle_departure(vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,departed_at,recorded_at)
      SELECT vin,source,location_code,year,make,model,available_date,first_seen_at,first_sighting,missing_since_at,${commitClaimMs}
      FROM inventory.vehicle WHERE vin IN (${vins([...change.missing, ...change.deleted])}) ON CONFLICT(vin,departed_at) DO NOTHING`;

    if (change.retiredMirrors.length)
      yield* sql`DELETE FROM inventory.vehicle_departure d USING inventory.vehicle v WHERE (d.vin,d.source,d.location_code,d.first_seen_at)=(v.vin,v.source,v.location_code,v.first_seen_at) AND v.vin IN (${vins(change.retiredMirrors)})`;

    const removals = [...change.deleted, ...change.retiredMirrors];

    if (removals.length) {
      const removed = vins(removals);
      yield* sql`DELETE FROM inventory.vehicle_observation WHERE vin IN (${removed})`;
      yield* sql`DELETE FROM inventory.vehicle WHERE vin IN (${removed})`;
    }

    yield* sql`INSERT INTO inventory.yard_arrival_baseline(source,location_code,established_at) SELECT ${scope.source},${scope.code},${commitClaimMs}
      WHERE EXISTS(SELECT FROM inventory.vehicle WHERE source=${scope.source} AND location_code=${scope.code}) ON CONFLICT DO NOTHING`;

    for (const idNorm of unplannedFamilies) planned?.add(idNorm);

    if (previousYard.length || page?.reprojectYard)
      for (const row of existing)
        if (
          row.source === scope.source &&
          row.location_code === scope.code &&
          !promotedFrom.has(row.vin) &&
          !change.deferredPromotedFrom.has(row.vin)
        )
          change.changed.add(row.vin);

    let projected = 0;

    if (change.changed.size > 0) {
      const changed = vins(change.changed);
      yield* sql`DELETE FROM search.vehicle WHERE vin IN (${changed})`;

      projected = yield* projectSearchRows(
        sql`(${changed}) AS c(vin) JOIN inventory.vehicle v ON c.vin=v.vin`,
      );
    }

    const affected = new Map<string, { source: string; code: string }>();

    for (const row of [...existing, ...change.upserts]) {
      if (change.changed.has(row.vin))
        affected.set(JSON.stringify([row.source, row.location_code]), {
          source: row.source,
          code: row.location_code,
        });
    }

    const changedYards = [...affected.values()];

    if (!page) {
      yield* advanceYardLastSeenAt(scope, commitClaimMs);
      yield* refreshYardFacets(changedYards);
    }

    if (projected !== change.changed.size - change.deleted.length - change.retiredMirrors.length)
      return yield* bad(
        "A changed yard vehicle has no search projection. The transaction will roll back.",
      );

    const firstMissing = new Set(change.missing);
    const restored = new Set(change.restored);
    let newestArrival: number | null = null;

    for (const row of change.upserts)
      newestArrival = Math.max(newestArrival ?? 0, row.first_seen_at);

    for (const row of existing)
      if (
        row.source === scope.source &&
        row.location_code === scope.code &&
        ((firstMissing.has(row.vin) && row.missing_since_at === null) || restored.has(row.vin))
      )
        newestArrival = Math.max(newestArrival ?? 0, row.first_seen_at);

    return {
      newestArrival,
      changedYards,
      upserted: change.upserts.length,
      promoted: change.promoted.length,
      restored: change.restored.length,
      heartbeatUpdated: heartbeatWrites.length,
      heartbeatSkipped: change.heartbeat.length - heartbeatWrites.length,
      keptFrozen: freezeKept.length,
      markedMissing: change.missing.length,
      deleted: change.deleted.length,
      retiredMirrors: change.retiredMirrors.length,
      projected,
    };
  });
}

export const advanceYardLastSeenAt = Effect.fnUntraced(function* (
  scope: { readonly source: string; readonly code: string },
  commitClaimMs: number,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE inventory.yard
    SET last_seen_at = GREATEST(COALESCE(last_seen_at, 0), ${commitClaimMs})
    WHERE source = ${scope.source} AND code = ${scope.code}`;
});

export const refreshYardFacets = Effect.fnUntraced(function* (
  changedYards: readonly { source: string; code: string }[],
) {
  const sql = yield* SqlClient.SqlClient;
  const yards = sql`jsonb_to_recordset(${JSON.stringify(changedYards)}::jsonb) AS y(source text,code text)`;
  yield* sql`DELETE FROM search.facet_count f USING ${yards} WHERE (f.source,f.location_code)=(y.source,y.code)`;
  yield* sql`INSERT INTO search.facet_count(source,location_code,service,make,make_aliases,year,color,vehicles)
      SELECT s.source,s.location_code,service,make,make_aliases,year,color,count(*) FROM search.vehicle s JOIN ${yards} ON (s.source,s.location_code)=(y.source,y.code)
      GROUP BY s.source,s.location_code,service,make,make_aliases,year,color`;

  const mismatch = yield* sql`SELECT FROM ${yards}
      WHERE (SELECT count(*) FROM inventory.vehicle v WHERE (v.source,v.location_code)=(y.source,y.code)) <>
            (SELECT coalesce(sum(f.vehicles),0) FROM search.facet_count f WHERE (f.source,f.location_code)=(y.source,y.code)) LIMIT 1`;

  if (mismatch.length)
    return yield* bad(
      "An affected yard's inventory and search facet totals disagree. The transaction will roll back.",
    );
});
