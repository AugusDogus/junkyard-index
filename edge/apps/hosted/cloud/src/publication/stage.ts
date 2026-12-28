import { censusPartDigest } from "./digest.ts";

export { censusPartDigest } from "./digest.ts";

import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CensusIdentity, CensusPart, CensusPlan } from "./contracts.ts";
import { previousSourceCensus, scopedSourcePrior } from "./baseline.ts";
import { conflict } from "./source-policy.ts";

const strict = { onExcessProperty: "error" } as const;

export const openSourceCensus = Effect.fnUntraced(function* (input: CensusPlan) {
  const plan = yield* Schema.decodeUnknownEffect(CensusPlan)(input, strict);
  const sql = yield* SqlClient.SqlClient;
  const yards = new Set(plan.yards.map((y) => y.code));

  const acceptedYards = new Set(
    plan.yards.flatMap((y) => (y.disposition === "accepted" ? [y.code] : [])),
  );

  if (
    (plan.confirmedDropYards !== undefined &&
      (new Set(plan.confirmedDropYards).size !== plan.confirmedDropYards.length ||
        plan.confirmedDropYards.some((code) => !acceptedYards.has(code)))) ||
    (plan.keptYards !== undefined &&
      (new Set(plan.keptYards.map((entry) => entry.code)).size !== plan.keptYards.length ||
        plan.keptYards.some(
          (entry) =>
            !acceptedYards.has(entry.code) ||
            new Set(entry.vehicles.map((v) => v.vin)).size !== entry.vehicles.length,
        ))) ||
    yards.size !== plan.yards.length ||
    new Date(plan.startedAt).toISOString().slice(0, 10) !== plan.day
  )
    return yield* conflict(
      "The source closure contains duplicate yard dispositions or a mismatched UTC start day.",
    );
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.source_census'),hashtext(${plan.source}))`;
      yield* previousSourceCensus(plan.source);

      const opened =
        yield* sql`INSERT INTO inventory.source_census AS c(source,day,run_id,closure_sha256,plan)
    VALUES(${plan.source},${plan.day}::date,${plan.runId},${plan.closureSha256},${JSON.stringify(plan)}::jsonb)
    ON CONFLICT(source,day,run_id) DO UPDATE SET plan=c.plan WHERE c.plan=excluded.plan RETURNING 1`;

      if (opened.length !== 1)
        return yield* conflict(
          "The existing source run has a different immutable closure manifest.",
        );
    }),
  );
});

export const lockSourceCensus = Effect.fnUntraced(function* (input: CensusIdentity) {
  const id = yield* Schema.decodeUnknownEffect(CensusIdentity)(input, strict);
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    plan: unknown;
    receipt: unknown;
  }>`SELECT plan,receipt FROM inventory.source_census WHERE
    source=${id.source} AND day=${id.day}::date AND run_id=${id.runId} AND closure_sha256=${id.closureSha256} FOR UPDATE`;

  const [run] = rows;

  if (!run) return yield* conflict("The source run identity or closure digest is unknown.");

  return {
    plan: yield* Schema.decodeUnknownEffect(CensusPlan)(run.plan, strict),
    receipt: run.receipt,
  };
});

export const refreshOpenSourceCensusPriorAccepted = Effect.fnUntraced(function* (
  input: CensusIdentity,
) {
  const id = yield* Schema.decodeUnknownEffect(CensusIdentity)(input, strict);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.source_census'),hashtext(${id.source}))`;
      const { plan, receipt } = yield* lockSourceCensus(id);

      if (receipt !== null) return plan;

      const currentPrior = yield* scopedSourcePrior(id.source, plan.yards);

      if (currentPrior === plan.priorAccepted) return plan;

      const refreshed: CensusPlan = { ...plan, priorAccepted: currentPrior };

      yield* sql`UPDATE inventory.source_census
        SET plan=${JSON.stringify(refreshed)}::jsonb
        WHERE source=${id.source} AND day=${id.day}::date AND run_id=${id.runId}
          AND closure_sha256=${id.closureSha256} AND receipt IS NULL`;

      return refreshed;
    }),
  );
});

export const stageSourceCensusPart = Effect.fnUntraced(function* (
  id: CensusIdentity,
  input: CensusPart,
) {
  const part = yield* Schema.decodeUnknownEffect(CensusPart)(input, strict);
  const sql = yield* SqlClient.SqlClient;
  const sha = censusPartDigest(part);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { plan, receipt } = yield* lockSourceCensus(id);

      if (plan.parts[part.ordinal] !== sha)
        return yield* conflict("The normalized source part digest differs from the closure plan.");

      const prior =
        yield* sql`SELECT 1 FROM inventory.source_census_part WHERE source=${id.source} AND day=${id.day}::date AND run_id=${id.runId} AND ordinal=${part.ordinal} AND sha256=${sha}`;

      if (prior.length || receipt !== null) return;
      const roster = new Map(plan.yards.map((y) => [y.code, y.disposition]));
      const evidence = new Map<string, Set<string>>();

      for (const row of part.observed) {
        if (roster.get(row.locationCode) !== "accepted")
          return yield* conflict(
            "Observed donor belongs to a yard outside the accepted source scope.",
          );
        const seen = evidence.get(row.locationCode) ?? new Set<string>();
        seen.add(row.vin);
        evidence.set(row.locationCode, seen);
      }

      const yards = new Set(part.yards.map((y) => y.code));

      if (
        yards.size !== part.yards.length ||
        part.yards.some((y) => y.source !== id.source || roster.get(y.code) !== "accepted") ||
        part.vehicles.some(
          (v) =>
            v.source !== id.source ||
            roster.get(v.locationCode) !== "accepted" ||
            !evidence.get(v.locationCode)?.has(v.vin),
        ) ||
        part.raw < part.processed ||
        part.processed < part.vehicles.length
      )
        return yield* conflict(
          "The staged yard, donor observations or counters disagree with the source closure.",
        );
      const prefix = sql`${id.source},${id.day}::date,${id.runId}`;
      yield* sql`INSERT INTO inventory.source_census_part(source,day,run_id,ordinal,sha256,raw,processed,rejected,reported_duplicates)
      VALUES(${prefix},${part.ordinal},${sha},${part.raw},${part.processed},${part.rejected},${part.reportedDuplicates ?? 0})`;
      yield* sql`INSERT INTO inventory.source_census_yard AS y(source,day,run_id,code,ordinal,data)
      SELECT ${prefix},v->>'code',${part.ordinal},v FROM jsonb_array_elements(${JSON.stringify(part.yards)}::jsonb) v
      ON CONFLICT(source,day,run_id,code) DO UPDATE SET data=excluded.data,ordinal=excluded.ordinal WHERE excluded.ordinal>y.ordinal`;
      yield* sql`INSERT INTO inventory.source_census_observation
      SELECT ${prefix},v->>'vin',v->>'locationCode' FROM jsonb_array_elements(${JSON.stringify(part.observed)}::jsonb) v ON CONFLICT DO NOTHING`;

      const vehicles = part.vehicles.map((data, position) => {
        const at = data.availableDate === null ? NaN : Date.parse(data.availableDate);

        return {
          data,
          position,
          at: Number.isFinite(at) && at <= plan.startedAt + 86_400_000 ? at : null,
        };
      });

      yield* sql`INSERT INTO inventory.source_census_vehicle AS c(source,day,run_id,vin,code,ordinal,position,arrival_ms,data)
      SELECT DISTINCT ON ((data->>'vin') COLLATE "C") ${prefix},data->>'vin',data->>'locationCode',${part.ordinal},position,at,data
      FROM jsonb_to_recordset(${JSON.stringify(vehicles)}::jsonb) AS r(data jsonb,position integer,at bigint)
      ORDER BY (data->>'vin') COLLATE "C",position
      ON CONFLICT(source,day,run_id,vin) DO UPDATE SET (code,ordinal,position,arrival_ms,data)=
        (excluded.code,excluded.ordinal,excluded.position,excluded.arrival_ms,excluded.data)
      WHERE (excluded.ordinal,excluded.position)<(c.ordinal,c.position)`;
    }),
  );
});
