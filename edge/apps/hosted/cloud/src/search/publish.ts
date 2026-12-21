import { Vehicle, Yard } from "@junkyard-index/inventory";
import { Effect, Schema } from "effect";
import { SqlClient, Statement } from "effect/sql";
import { indexRecord } from "./index-record.ts";

class InvalidProjection extends Schema.TaggedError<InvalidProjection>()("InvalidProjection", {
  message: Schema.String,
}) {}

const Batch = Schema.Array(Schema.Struct({ vehicle: Vehicle, yard: Yard }));

const Receipt = Schema.Tuple([
  Schema.Struct({ inventory: Schema.Int, indexed: Schema.Int, counted: Schema.Int }),
]);

// The caller owns the transaction and supplies a relation with inventory.vehicle aliased as v.
export const projectSearchRows = (candidates: Statement.Fragment) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let after: string | undefined;
    let total = 0;

    while (true) {
      const page = yield* sql`SELECT row_to_json(v) AS vehicle, row_to_json(y) AS yard
        FROM ${candidates} JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        ${after === undefined ? sql`` : sql`WHERE v.vin > ${after}`} ORDER BY v.vin LIMIT 1500`;

      const rows = yield* Schema.decodeUnknownEffect(Batch)(page).pipe(
        Effect.mapError(
          () =>
            new InvalidProjection({
              message: `Source rows after ${total} indexed vehicles failed schema validation. The transaction will roll back.`,
            }),
        ),
      );

      const last = rows.at(-1);

      if (!last) break;
      const records = rows.map(({ vehicle, yard }) => indexRecord(vehicle, yard));
      yield* sql`INSERT INTO search.vehicle (
        vin, search_vin, source, location_code, service, make, make_aliases, year, color,
        known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card,
        drivetrain, transmission_kind, engine_specs, trim_lower
      ) SELECT vin, search_vin, source, location_code, service, make, make_aliases, year, color,
        known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, to_tsvector('simple', words), card,
        drivetrain, transmission_kind, engine_specs, trim_lower
        FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS r(
          vin text, search_vin text, source text, location_code text, service text, make text,
          make_aliases text[], year integer, color text, known smallint, arrival_ts bigint, first_seen bigint,
          alert_eligible boolean, vin_tokens text[], search_tokens text[], words text, card jsonb,
          drivetrain text, transmission_kind text, engine_specs text[], trim_lower text
        )`;
      total += rows.length;
      after = last.vehicle.vin;

      if (total % 30000 === 0) yield* Effect.logInfo("Projected vehicles", { total });
    }

    return total;
  });

export const refreshDefaultCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [proof] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ verified: Schema.Boolean })]),
  )(yield* sql`SELECT search.verify_default_count() AS verified`);

  return proof.verified;
});

export const publishFacetCounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO search.facet_count (source, location_code, service, make, make_aliases, year, color, vehicles)
      SELECT source, location_code, service, make, make_aliases, year, color, count(*)
      FROM search.vehicle GROUP BY source, location_code, service, make, make_aliases, year, color`;

  const [receipt] = yield* Schema.decodeUnknownEffect(Receipt)(
    yield* sql`SELECT
      (SELECT count(*)::integer FROM inventory.vehicle) AS inventory,
      (SELECT count(*)::integer FROM search.vehicle) AS indexed,
      (SELECT coalesce(sum(vehicles),0)::integer FROM search.facet_count) AS counted`,
  );

  if (!(yield* refreshDefaultCount))
    return yield* new InvalidProjection({
      message:
        "Search facets disagree with the indexed source and yard service counts. Reconcile the projections before retrying publication.",
    });

  return receipt;
});
