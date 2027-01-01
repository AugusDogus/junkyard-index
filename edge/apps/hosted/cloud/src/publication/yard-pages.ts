import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  keepsArmyVin,
  keepsBristolVin,
  keepsCaltonVin,
  keepsChesterfieldVin,
  keepsPrattVin,
  keepsNorthwestVin,
  keepsPartsGaloreVin,
  keepsWrenchApartVin,
} from "../bristol/owners.ts";
import { normalizeRawStockForSql, selectPromotions, StoredVehicle } from "./changes.ts";
import { CensusVehicle, CensusYard, type CensusPlan } from "./contracts.ts";
import { conflict } from "./source-policy.ts";
import {
  advanceYardLastSeenAt,
  loadVinDecodes,
  reconcileYardInventory,
  checkYardSearch,
} from "./reconcile-yard.ts";

// The pinned legacy priority list puts these six immediately after Bristol and before VinPlus.
const higherPriorityThanVinplus = new Set([
  "alshned",
  "hollanderstores",
  "cstruck",
  "heavytruckparts",
  "allied",
  "byot",
]);

// Exact production reconciliation priority order (index 0 = highest).
const sourcePriorityRank = new Map<string, number>(
  [
    "row52",
    "pyp",
    "pullapart",
    "upullitne",
    "upullitdavie",
    "gopullit",
    "pullnsave",
    "tearapart",
    "wrenchapart",
    "upullrparts",
    "ipullupull",
    "upullitwa",
    "partsgalore",
    "rtp",
    "nvpap",
    "pontiac",
    "aero",
    "vanderhaags",
    "chesterfield",
    "utpap",
    "tritown",
    "whitebradstreet",
    "midway",
    "rightway",
    "ddauto",
    "rivervalley",
    "fenix",
    "importapart",
    "army",
    "idipull",
    "bigd",
    "pullsavewa",
    "littleton",
    "michigantruck",
    "joliet",
    "alln1",
    "grandpajohns",
    "pickers",
    "pipes",
    "uwrench",
    "millerstown",
    "pickapartva",
    "mccauley",
    "rustyhook",
    "aviation",
    "chaz",
    "citymotors",
    "awap",
    "clearsalvage",
    "aplus",
    "central",
    "northwest",
    "coutu",
    "kodak",
    "six03",
    "rohner",
    "pratt",
    "cars4parts",
    "meeks",
    "brandywine",
    "rmmdtp",
    "calton",
    "bigtruckpage",
    "speedys",
    "sandw",
    "denton",
    "beavers",
    "indianriver",
    "scotts",
    "oem",
    "dutchers",
    "alsauto",
    "chasencars",
    "weberbrothers",
    "hawaiiparts",
    "modernmuscle",
    "carsandparts",
    "spartan",
    "oemgarage",
    "hagerman",
    "kandr",
    "jimsimport",
    "lonestarimports",
    "alshned",
    "hollanderstores",
    "cstruck",
    "allied",
    "byot",
    "heavytruckparts",
    "vinplus",
    "urgiis",
    "harrys",
    "budget",
    "ipullupullca",
    "standardupic",
    "weller",
    "picknpullsa",
    "route34",
    "cfpickandpay",
    "jandj",
    "ewepullet",
    "luckyselfserve",
    "lomoca",
    "jacksused",
    "acepickapart",
    "thoroldauto",
    "paulthin",
    "upickitaz",
    "genesismetalrecycling",
    "wangelinsparts",
    "autorecycler",
  ].map((name, index) => [name, index]),
);

function protectsLiveOwner(source: CensusPlan["source"], old: string, missing: number | null) {
  if (missing !== null) return false;

  switch (source) {
    case "row52":
      return false;
    case "pyp":
      return old === "row52";
    case "pullapart":
      return old === "row52" || old === "pyp";
    case "pullnsave":
      return (
        old === "row52" ||
        old === "pyp" ||
        old === "pullapart" ||
        old === "upullitdavie" ||
        old === "gopullit"
      );
    case "pratt":
      return keepsPrattVin(old);
    case "northwest":
      return keepsNorthwestVin(old);
    case "partsgalore":
      return keepsPartsGaloreVin(old);
    case "army":
      return keepsArmyVin(old);
    case "calton":
      return keepsCaltonVin(old);
    case "wrenchapart":
      return keepsWrenchApartVin(old);
    case "chesterfield":
      return keepsChesterfieldVin(old);
    case "hollanderstores":
      return old === "alshned" || keepsBristolVin(old, missing);
    case "vinplus":
      return higherPriorityThanVinplus.has(old) || keepsBristolVin(old, missing);
    default: {
      const oldRank = sourcePriorityRank.get(old) ?? Number.POSITIVE_INFINITY;
      const nextRank = sourcePriorityRank.get(source) ?? Number.POSITIVE_INFINITY;

      return oldRank < nextRank;
    }
  }
}

export const nonCanonicalLiveSql = (
  sql: SqlClient.SqlClient,
) => sql`(v.missing_since_at IS NULL AND NOT (
  (v.vin ~ '^[A-HJ-NPR-Z0-9]{17}$'
    OR (v.year >= 1886 AND v.year < 1981 AND v.vin ~ '^[A-Z0-9]{5,16}$' AND v.vin ~ '[0-9]'))
  AND v.vin <> repeat(left(v.vin, 1), length(v.vin))
))`;

const planYardPromotions = Effect.fnUntraced(function* (
  plan: CensusPlan,
  code: string,
  nvRange: { readonly start: string; readonly end: string } | null,
  indexVersion: number,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const nonCanonicalLive = nonCanonicalLiveSql(sql);

  const priorRows = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        vehicle: StoredVehicle,
        newer: Schema.Boolean,
        observed: Schema.Boolean,
      }),
    ),
  )(
    yield* sql`SELECT row_to_json(v) AS vehicle,
      greatest(${effectiveLastSeenAtSql(sql, "v", "y")},coalesce(y.last_seen_at,0),coalesce(v.missing_since_at,0),coalesce(o.observed_at,0))>${now} AS newer,
      EXISTS(SELECT 1 FROM inventory.source_census_observation obs
        WHERE (obs.source,obs.day,obs.run_id,obs.vin)=(${plan.source},${plan.day}::date,${plan.runId},v.vin)) AS observed
      FROM inventory.vehicle v
      JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
      LEFT JOIN inventory.vehicle_observation o USING(vin)
      WHERE v.source=${plan.source} AND v.location_code=${code}
        AND (${
          nvRange !== null
            ? sql`(v.vin >= ${nvRange.start} AND v.vin < ${nvRange.end}) OR ${nonCanonicalLive}`
            : nonCanonicalLive
        })`,
  );

  if (!priorRows.some((r) => r.vehicle.missing_since_at === null))
    return new Map<string, typeof StoredVehicle.Type>();

  const staged = yield* Schema.decodeUnknownEffect(Schema.Array(CensusVehicle))(
    (yield* sql<{ data: unknown }>`
      SELECT v.data FROM inventory.source_census_vehicle v
      WHERE (v.source,v.day,v.run_id,v.code)=(${plan.source},${plan.day}::date,${plan.runId},${code})
        AND (${
          nvRange !== null ? sql`(v.vin >= ${nvRange.start} AND v.vin < ${nvRange.end}) OR ` : sql``
        }NOT EXISTS (SELECT 1 FROM inventory.vehicle iv WHERE iv.vin = v.vin))`).map((r) => r.data),
  );

  if (!staged.length) return new Map<string, typeof StoredVehicle.Type>();

  const candidateRawStocks = [
    ...new Set(
      priorRows.flatMap((r) => {
        if (r.vehicle.missing_since_at !== null || VehicleKey.isSynthetic(r.vehicle.vin)) return [];
        const rawNorm = normalizeRawStockForSql(r.vehicle.stock_number);

        return rawNorm !== null ? [rawNorm] : [];
      }),
    ),
  ];

  const collidingStocks = new Set<string>();

  if (candidateRawStocks.length > 0) {
    const collisions = yield* sql<{ norm: string }>`
      WITH candidate(norm) AS (
        SELECT jsonb_array_elements_text(${JSON.stringify(candidateRawStocks)}::jsonb)
      )
      SELECT norm FROM (
        SELECT translate(regexp_replace(btrim(v.stock_number), '\\s+', ' ', 'g'),
          'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') AS norm
        FROM inventory.vehicle v
        WHERE v.source=${plan.source} AND v.location_code=${code}
          AND v.missing_since_at IS NULL AND v.stock_number IS NOT NULL
      ) live
      JOIN candidate USING(norm)
      GROUP BY norm HAVING count(*) > 1
      UNION
      SELECT norm FROM (
        SELECT translate(regexp_replace(btrim(v.data->>'stockNumber'), '\\s+', ' ', 'g'),
          'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') AS norm
        FROM inventory.source_census_vehicle v
        WHERE (v.source,v.day,v.run_id,v.code)=(${plan.source},${plan.day}::date,${plan.runId},${code})
          AND v.data->>'stockNumber' IS NOT NULL
      ) incoming
      JOIN candidate USING(norm)
      GROUP BY norm HAVING count(*) > 1`;

    for (const row of collisions) {
      const encoded = VehicleKey.normalizeYardId(row.norm);

      if (encoded !== null) collidingStocks.add(encoded);
    }
  }

  const realCandidates = staged.filter((v) => VehicleKey.isRealVin(v.vin));

  const observedNonSynthetic = new Set(
    priorRows
      .filter((r) => r.observed && !VehicleKey.isSynthetic(r.vehicle.vin))
      .map((r) => r.vehicle.vin),
  );

  const approved = selectPromotions(
    staged,
    priorRows.map((r) => r.vehicle),
    { source: plan.source, code },
    indexVersion,
    yield* loadVinDecodes(realCandidates),
    undefined,
    observedNonSynthetic,
    collidingStocks,
  );

  const promotedVins = new Set([...approved.values()].map((v) => v.vin));

  if (priorRows.some((r) => r.newer && promotedVins.has(r.vehicle.vin)))
    return yield* conflict(
      "A newer observation already owns part of this census. Reconcile the commit claim before publishing.",
    );

  return approved;
});

export const reconcileCensusYards = Effect.fnUntraced(function* (
  plan: CensusPlan,
  now: number,
  preservedVinsByYard?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const sql = yield* SqlClient.SqlClient;
  const key = sql`(source,day,run_id)=(${plan.source},${plan.day}::date,${plan.runId})`;
  // Freeze all donor memberships before moving a VIN between two accepted yards.
  yield* sql`CREATE TEMP TABLE census_membership(code text COLLATE "C",vin text COLLATE "C",PRIMARY KEY(code,vin)) ON COMMIT DROP`;
  yield* sql`INSERT INTO census_membership
    SELECT location_code,vin FROM inventory.vehicle WHERE source=${plan.source} AND location_code IN(
      SELECT v->>'code' FROM jsonb_array_elements(${JSON.stringify(plan.yards)}::jsonb) v WHERE v->>'disposition'='accepted')
    UNION SELECT code,vin FROM inventory.source_census_observation WHERE ${key}`;

  const affected = new Map<string, { code: string; source: string }>();

  const arrivals = new Map<string, number>();
  const accepted = new Set<string>();

  for (const entry of plan.yards) {
    if (entry.disposition !== "accepted") continue;

    const yardKey = YardPath.key({ source: plan.source, code: entry.code });
    accepted.add(yardKey);

    const [yard] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ data: CensusYard })]),
    )(
      yield* sql`SELECT data FROM inventory.source_census_yard WHERE ${key} AND code=${entry.code}`,
    );

    const nvRange = VehicleKey.yardPrefix(plan.source, entry.code);

    const [status] = yield* sql<{
      baselined: boolean;
      renamed: boolean;
      has_synthetic: boolean;
      has_rekeyable: boolean;
      index_version: number;
    }>`SELECT
      EXISTS(SELECT 1 FROM inventory.yard_arrival_baseline WHERE source=${plan.source} AND location_code=${entry.code}) AS baselined,
      EXISTS(SELECT 1 FROM inventory.yard WHERE source=${plan.source} AND code=${entry.code} AND
        (name,city,operator) IS DISTINCT FROM (${yard.data.name},${yard.data.city},${yard.data.operator})) AS renamed,
      ${
        nvRange !== null
          ? sql`EXISTS(SELECT 1 FROM inventory.vehicle WHERE source=${plan.source} AND location_code=${entry.code} AND vin >= ${nvRange.start} AND vin < ${nvRange.end})`
          : sql`false`
      } AS has_synthetic,
      EXISTS(SELECT 1 FROM inventory.vehicle v WHERE v.source=${plan.source} AND v.location_code=${entry.code}
        AND ${nonCanonicalLiveSql(sql)}) AS has_rekeyable,
      (SELECT index_version FROM inventory.publication_bootstrap) AS index_version`;

    if (!status) return yield* conflict("Unable to read the publishing yard's prior state.");
    const plannedFamilies = new Set<string>();

    const approvedPromotions = status.has_rekeyable
      ? yield* planYardPromotions(plan, entry.code, nvRange, status.index_version, now)
      : new Map<string, typeof StoredVehicle.Type>();

    let after = "";
    const batchLimit = 2_000;

    while (true) {
      const members = yield* sql<{ vin: string; present: boolean; data: unknown }>`SELECT m.vin,
        EXISTS(SELECT 1 FROM inventory.source_census_observation o WHERE (o.source,o.day,o.run_id,o.vin)=
          (${plan.source},${plan.day}::date,${plan.runId},m.vin)) AS present,v.data
        FROM census_membership m LEFT JOIN inventory.source_census_vehicle v ON (v.source,v.day,v.run_id,v.code,v.vin)=
          (${plan.source},${plan.day}::date,${plan.runId},m.code,m.vin)
        WHERE m.code=${entry.code} AND m.vin>${after} ORDER BY m.vin LIMIT ${batchLimit}`;

      const vehicles = yield* Schema.decodeUnknownEffect(Schema.Array(CensusVehicle))(
        members.flatMap((m) => (m.data === null ? [] : [m.data])),
      );

      const change = yield* reconcileYardInventory(
        {
          yards: [yard.data],
          preservedVins: preservedVinsByYard?.get(entry.code),
          vehicles,
          observedVins: members.filter((m) => m.present).map((m) => m.vin),
        },
        now,
        {
          source: plan.source,
          code: entry.code,
          keepsOwner: (old, missing) => protectsLiveOwner(plan.source, old, missing),
        },
        {
          vins: members.map((m) => m.vin),
          baselined: status.baselined,
          reprojectYard: status.renamed,
          yardHasSynthetic: status.has_synthetic,
          plannedFamilies,
          approvedPromotions,
        },
      );

      if (change.newestArrival !== null)
        arrivals.set(yardKey, Math.max(arrivals.get(yardKey) ?? 0, change.newestArrival));

      for (const item of change.changedYards)
        affected.set(JSON.stringify([item.source, item.code]), item);
      const last = members.at(-1);

      if (members.length < batchLimit || !last) break;
      after = last.vin;
    }

    // Advance yard.last_seen_at only after every batch for this yard has frozen
    // kept and departing vehicles against the prior yard.last_seen_at.
    yield* advanceYardLastSeenAt({ source: plan.source, code: entry.code }, now);

    affected.set(JSON.stringify([plan.source, entry.code]), {
      source: plan.source,
      code: entry.code,
    });
  }

  const changed = [...affected.values()];
  yield* checkYardSearch(changed);

  return { source: plan.source, committedAt: now, affected: changed, arrivals, accepted };
});
