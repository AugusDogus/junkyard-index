import { IngestionSource } from "@junkyard-index/inventory/source";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CensusIdentity, CensusPart, CensusPlan, CensusVehicle } from "./contracts.ts";
import { censusPartDigest } from "./digest.ts";
import { publishYardDirectory } from "./directory.ts";
import { conflict } from "./source-policy.ts";

const Identity = Schema.Struct({ ...CensusIdentity.fields, source: IngestionSource });

export const DirectoryReconciliation = Schema.Struct({
  identity: Identity,
  parts: Schema.NonEmptyArray(Schema.Json),
});

const Plan = Schema.Struct({
  ...Identity.fields,
  startedAt: CensusPlan.fields.startedAt,
  ordinaryClock: Schema.Struct({
    commitStartedAt: CensusPlan.fields.startedAt,
    publishedAt: CensusPlan.fields.startedAt,
  }),
  parts: CensusPlan.fields.parts,
  yards: CensusPlan.fields.yards,
  expected: CensusPlan.fields.expected,
});

const Receipt = Schema.Struct({
  ...Identity.fields,
  committedAt: CensusPlan.fields.startedAt,
  accepted: Schema.Natural,
  observed: Schema.Natural,
  yards: Schema.Natural,
});

const Part = Schema.Struct({
  ordinal: CensusPart.fields.ordinal,
  observed: CensusPart.fields.observed,
  vehicles: Schema.Array(
    Schema.Struct({
      source: IngestionSource,
      vin: CensusVehicle.fields.vin,
      locationCode: CensusVehicle.fields.locationCode,
    }),
  ),
});

const acceptedMembership = (proof: typeof DirectoryReconciliation.Type, plan: typeof Plan.Type) =>
  Effect.gen(function* () {
    if (proof.parts.length !== plan.parts.length)
      return yield* conflict("Supply every normalized part from the accepted source run.");

    const accepted = new Map<string, Set<string>>();
    const observed = new Set<string>();
    const owners = new Map<string, string>();
    const dispositions = new Map(plan.yards.map((yard) => [yard.code, yard.disposition]));

    if (dispositions.size !== plan.yards.length)
      return yield* conflict("The accepted source plan repeats a yard.");

    for (const yard of plan.yards)
      if (yard.disposition === "accepted") accepted.set(yard.code, new Set());

    for (const [ordinal, raw] of proof.parts.entries()) {
      const part = yield* Schema.decodeUnknownEffect(Part)(raw);

      if (part.ordinal !== ordinal || censusPartDigest(raw) !== plan.parts[ordinal])
        return yield* conflict("A normalized part does not match the accepted source plan.");

      for (const observation of part.observed) {
        if (!accepted.has(observation.locationCode))
          return yield* conflict("A donor observation falls outside the accepted yard roster.");
        observed.add(observation.vin);
      }

      for (const row of part.vehicles) {
        const vins = accepted.get(row.locationCode);

        if (row.source !== plan.source || !vins)
          return yield* conflict("A normalized vehicle falls outside the accepted yard roster.");

        // The source writer selects the first occurrence by part ordinal and position.
        if (!owners.has(row.vin)) {
          owners.set(row.vin, row.locationCode);
          vins.add(row.vin);
        }
      }
    }

    return { accepted, observed, owners, dispositions };
  });

export const reconcileAcceptedYardDirectory = Effect.fnUntraced(function* (
  proof: typeof DirectoryReconciliation.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const { source, day, runId, closureSha256 } = proof.identity;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.source_census'),hashtext(${source}))`;
      const key = sql`(source,day,run_id)=(${source},${day}::date,${runId})`;

      const [run] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ plan: Plan, receipt: Schema.NullOr(Receipt) })),
      )(
        yield* sql`SELECT plan,receipt FROM inventory.source_census
        WHERE ${key} AND closure_sha256=${closureSha256} FOR UPDATE`,
      );

      if (!run?.receipt)
        return yield* conflict("The source run has no accepted receipt for this identity.");

      const { plan, receipt } = run;
      const { committedAt } = receipt;
      const { commitStartedAt: ordinaryCheckedAt, publishedAt } = plan.ordinaryClock;

      if (
        [plan, receipt].some(
          (row) =>
            row.source !== source ||
            row.day !== day ||
            row.runId !== runId ||
            row.closureSha256 !== closureSha256,
        ) ||
        new Date(plan.startedAt).toISOString().slice(0, 10) !== day ||
        ordinaryCheckedAt < plan.startedAt ||
        publishedAt < ordinaryCheckedAt ||
        publishedAt > committedAt
      )
        return yield* conflict("The accepted run identity or ordinary publication clock differs.");

      const { accepted, observed, owners, dispositions } = yield* acceptedMembership(proof, plan);

      if (
        accepted.size === 0 ||
        accepted.size !== receipt.yards ||
        owners.size !== plan.expected.unique ||
        owners.size !== receipt.accepted ||
        observed.size !== receipt.observed
      )
        return yield* conflict("The normalized source roster differs from the accepted receipt.");

      // Match the source writer's relation order so its inventory and publication
      // clocks cannot advance between the exact membership check and projection.
      yield* sql`LOCK TABLE inventory.crawl_publication,inventory.yard,inventory.vehicle IN SHARE MODE`;

      const newer = yield* sql`SELECT 1 FROM inventory.crawl_publication
        WHERE source=${source} AND (day>${day}::date OR committed_at>${committedAt}) LIMIT 1`;

      if (newer.length)
        return yield* conflict("A newer source publication already owns this yard inventory.");

      const [directory] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ at: Schema.NullOr(CensusPlan.fields.startedAt) })),
      )(
        yield* sql`SELECT committed_at::float8 AS at FROM inventory.native_yard_directory
        WHERE singleton FOR UPDATE`,
      );

      if (!directory || (directory.at !== null && directory.at > committedAt))
        return yield* conflict(
          "The native yard directory needs its bootstrap or already has newer output.",
        );

      const parts = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            ordinal: CensusPart.fields.ordinal,
            sha256: Identity.fields.closureSha256,
          }),
        ),
      )(
        yield* sql`SELECT ordinal,sha256 FROM inventory.source_census_part WHERE ${key} ORDER BY ordinal`,
      );

      if (
        parts.length !== plan.parts.length ||
        parts.some((p, i) => p.ordinal !== i || p.sha256 !== plan.parts[i])
      )
        return yield* conflict(
          "The normalized part hashes disagree with the accepted part ledger.",
        );

      const yards = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            code: Schema.NonEmptyString,
            disposition: Schema.Literals(["accepted", "preserved"]),
            accepted: Schema.Natural,
            linked: Schema.Boolean,
          }),
        ),
      )(
        yield* sql`SELECT y.code,y.disposition,y.accepted,coalesce(
        p.digest=${closureSha256} AND p.committed_at=${committedAt} AND p.started_at=${plan.startedAt}
        AND p.accepted=y.accepted AND p.observed=y.observed,false) AS linked
        FROM inventory.source_census_published_yard y LEFT JOIN inventory.crawl_publication p
          ON (p.source,p.day,p.yard)=(y.source,y.day,y.code)
        WHERE (y.source,y.day,y.run_id)=(${source},${day}::date,${runId})`,
      );

      if (
        yards.length !== dispositions.size ||
        yards.some(
          (yard) =>
            dispositions.get(yard.code) !== yard.disposition ||
            yard.accepted !== (accepted.get(yard.code)?.size ?? 0) ||
            (yard.accepted > 0 && !yard.linked),
        )
      )
        return yield* conflict(
          "The accepted yard receipts differ from the normalized source roster.",
        );

      const live = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            code: Schema.NonEmptyString,
            vin: Schema.NonEmptyString,
            firstSeen: CensusPlan.fields.startedAt,
            arrival: Schema.Boolean,
          }),
        ),
      )(
        yield* sql`SELECT location_code AS code,vin,first_seen_at::float8 AS "firstSeen",
        first_sighting='arrival' AS arrival FROM inventory.vehicle WHERE source=${source}
        AND location_code IN ${sql.in([...accepted.keys()])} AND missing_since_at IS NULL`,
      );

      if (live.length !== owners.size || live.some((row) => owners.get(row.vin) !== row.code))
        return yield* conflict(
          "Live VIN membership differs from the accepted run. Keep the current directory and reconcile the source.",
        );

      const affected = [...accepted.keys()].map((code) => ({ source, code }));
      const arrivals = new Map<string, number>();

      for (const row of live) {
        if (!row.arrival) continue;
        const key = YardPath.key({ source, code: row.code });
        arrivals.set(key, Math.max(arrivals.get(key) ?? 0, row.firstSeen));
      }

      yield* publishYardDirectory({
        source,
        committedAt,
        ordinaryCheckedAt,
        affected,
        arrivals,
        accepted: new Set(affected.map(YardPath.key)),
        recount: "every-yard",
      });

      return {
        source,
        day,
        runId,
        closureSha256,
        committedAt,
        ordinaryCheckedAt,
        yards: accepted.size,
        vehicles: live.length,
      };
    }),
  );
});
