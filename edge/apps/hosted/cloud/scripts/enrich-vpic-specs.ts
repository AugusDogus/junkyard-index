import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient } from "@effect/sql-pg";
import { VehicleSpecs } from "@junkyard-index/inventory/vehicle-specs";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { decodeVpicBatch, vinIdentity } from "../src/vpic/client.ts";

const Candidate = Schema.Struct({
  pattern: Schema.String,
  vin: Schema.String,
  year: Schema.Int,
});

const VehicleSpecRow = Schema.Struct({
  vin: Schema.String,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  drive_type: Schema.NullOr(Schema.String),
  cache_drive_type: Schema.NullOr(Schema.String),
  cache_displacement_l: Schema.NullOr(Schema.String),
  cache_cylinders: Schema.NullOr(Schema.Int),
  cache_engine_config: Schema.NullOr(Schema.String),
  cache_fuel_type: Schema.NullOr(Schema.String),
  cache_elec: Schema.NullOr(Schema.String),
  cache_turbo: Schema.NullOr(Schema.Boolean),
  cache_trans_style: Schema.NullOr(Schema.String),
  cache_trans_speeds: Schema.NullOr(Schema.Int),
});

const argv = process.argv.slice(2);
const skipVpic = argv.includes("--skip-vpic");
const limitArg = argv.find((arg) => arg.startsWith("--limit="));
const patternLimit = limitArg ? Number.parseInt(limitArg.slice("--limit=".length), 10) : 2500;

const enrichVpicCache = Effect.gen(function* () {
  if (skipVpic) {
    yield* Effect.logInfo("Skipping external NHTSA vPIC calls (--skip-vpic)");

    return 0;
  }

  const sql = yield* SqlClient.SqlClient;

  // Pick one representative active VIN per un-enriched vin_decode_cache pattern.
  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Candidate))(
    yield* sql`SELECT DISTINCT ON (c.pattern)
        c.pattern,
        v.vin,
        v.year
      FROM inventory.vin_decode_cache c
      JOIN inventory.vehicle v
        ON c.pattern = 'v2:' || substr(upper(btrim(v.vin)), 1, 8) || substr(upper(btrim(v.vin)), 10, 2)
           || CASE WHEN substr(upper(btrim(v.vin)), 3, 1) = '9' THEN substr(upper(btrim(v.vin)), 12, 3) ELSE '' END
           || ':' || v.year::text
      WHERE c.data IS NOT NULL
        AND NOT (c.data ? 'displacementL')
        AND v.missing_since_at IS NULL
      ORDER BY c.pattern, v.vin
      LIMIT ${Math.max(1, patternLimit)}`,
  );

  const requests = rows.flatMap((row) => {
    const id = vinIdentity(row.vin, row.year);

    return id ? [id] : [];
  });

  if (!requests.length) {
    yield* Effect.logInfo("All active VIN cache patterns already include vPIC spec fields.");

    return 0;
  }

  let updated = 0;

  for (let start = 0; start < requests.length; start += 250) {
    const slice = requests.slice(start, start + 250);
    const result = yield* decodeVpicBatch(slice);

    for (const [pattern, decoded] of result.decodes) {
      yield* sql`UPDATE inventory.vin_decode_cache
        SET data = coalesce(data, '{}'::jsonb) || ${JSON.stringify(decoded)}::jsonb,
            updated_at = ${Date.now()}
        WHERE pattern = ${pattern}`;
      updated++;
    }

    yield* Effect.logInfo("vPIC batch progress", {
      processed: Math.min(start + slice.length, requests.length),
      total: requests.length,
      updated,
      status: result.status,
    });

    if (result.status === "unavailable") break;
  }

  return updated;
});

const VerifiedRow = Schema.Array(Schema.Struct({ verified: Schema.Boolean }));

const verifyDefaultCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(VerifiedRow)(
    yield* sql`SELECT search.verify_default_count() AS verified`,
  );

  return rows[0]?.verified ?? false;
});

const backfillVehicleAndSearchSpecs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let after: string | undefined;
  let total = 0;
  let searchTouched = false;
  let defaultCountVerified = false;

  return yield* Effect.gen(function* () {
    while (true) {
      const page = yield* Schema.decodeUnknownEffect(Schema.Array(VehicleSpecRow))(
        yield* sql`SELECT
            v.vin,
            v.trim,
            v.engine,
            v.transmission,
            v.drive_type,
            c.data->>'driveType' AS cache_drive_type,
            c.data->>'displacementL' AS cache_displacement_l,
            (c.data->>'engineCylinders')::int AS cache_cylinders,
            c.data->>'engineConfiguration' AS cache_engine_config,
            c.data->>'fuelType' AS cache_fuel_type,
            c.data->>'electrificationLevel' AS cache_elec,
            (c.data->>'turbo')::boolean AS cache_turbo,
            c.data->>'transmissionStyle' AS cache_trans_style,
            (c.data->>'transmissionSpeeds')::int AS cache_trans_speeds
          FROM inventory.vehicle v
          LEFT JOIN inventory.vin_decode_cache c
            ON c.pattern = 'v2:' || substr(upper(btrim(v.vin)), 1, 8) || substr(upper(btrim(v.vin)), 10, 2)
               || CASE WHEN substr(upper(btrim(v.vin)), 3, 1) = '9' THEN substr(upper(btrim(v.vin)), 12, 3) ELSE '' END
               || ':' || v.year::text
          ${after === undefined ? sql`` : sql`WHERE v.vin > ${after}`}
          ORDER BY v.vin
          LIMIT 1000`,
      );

      const last = page.at(-1);

      if (!last) break;

      const updates = page.map((row) => {
        const drivetrain =
          VehicleSpecs.normalizeDrivetrain(row.drive_type) ??
          VehicleSpecs.normalizeDrivetrain(row.cache_drive_type);

        const engine =
          row.engine?.trim() ||
          VehicleSpecs.formatDecodedEngine({
            displacementL: row.cache_displacement_l,
            engineCylinders: row.cache_cylinders,
            engineConfiguration: row.cache_engine_config,
            turbo: row.cache_turbo,
            fuelType: row.cache_fuel_type,
          });

        const transmission =
          row.transmission?.trim() ||
          VehicleSpecs.formatDecodedTransmission({
            transmissionStyle: row.cache_trans_style,
            transmissionSpeeds: row.cache_trans_speeds,
          });

        const transmissionKind = VehicleSpecs.normalizeTransmissionKind(transmission);

        const engineSpecs = VehicleSpecs.normalizeEngineSpecs({
          engine,
          fuelType: row.cache_fuel_type,
          electrificationLevel: row.cache_elec,
          cylinders: row.cache_cylinders,
          turbo: row.cache_turbo,
        });

        const trimLower = VehicleSpecs.normalizeTrim(row.trim);

        return {
          vin: row.vin,
          drive_type: drivetrain,
          engine,
          transmission,
          drivetrain,
          transmission_kind: transmissionKind,
          engine_specs: [...engineSpecs],
          trim_lower: trimLower,
        };
      });

      const payload = JSON.stringify(updates);

      yield* sql`WITH batch AS (
          SELECT * FROM jsonb_to_recordset(${payload}::jsonb) AS r(
            vin text, drive_type text, engine text, transmission text,
            drivetrain text, transmission_kind text, engine_specs text[], trim_lower text
          )
        )
        UPDATE inventory.vehicle v
        SET drive_type = coalesce(b.drive_type, v.drive_type),
            engine = coalesce(nullif(btrim(v.engine), ''), b.engine),
            transmission = coalesce(nullif(btrim(v.transmission), ''), b.transmission)
        FROM batch b
        WHERE v.vin = b.vin
          AND (
            v.drive_type IS DISTINCT FROM coalesce(b.drive_type, v.drive_type)
            OR v.engine IS DISTINCT FROM coalesce(nullif(btrim(v.engine), ''), b.engine)
            OR v.transmission IS DISTINCT FROM coalesce(nullif(btrim(v.transmission), ''), b.transmission)
          )`;

      // Statement-level trigger search.invalidate_default_count() fires even if 0 rows match.
      searchTouched = true;

      yield* sql`WITH batch AS (
          SELECT * FROM jsonb_to_recordset(${payload}::jsonb) AS r(
            vin text, drive_type text, engine text, transmission text,
            drivetrain text, transmission_kind text, engine_specs text[], trim_lower text
          )
        )
        UPDATE search.vehicle s
        SET drivetrain = b.drivetrain,
            transmission_kind = b.transmission_kind,
            engine_specs = b.engine_specs,
            trim_lower = b.trim_lower,
            card = s.card
              || CASE WHEN b.engine IS NOT NULL AND (s.card->>'engine') IS NULL
                      THEN jsonb_build_object('engine', b.engine) ELSE '{}'::jsonb END
              || CASE WHEN b.transmission IS NOT NULL AND (s.card->>'transmission') IS NULL
                      THEN jsonb_build_object('transmission', b.transmission) ELSE '{}'::jsonb END
        FROM batch b
        WHERE s.vin = b.vin
          AND (
            s.drivetrain IS DISTINCT FROM b.drivetrain
            OR s.transmission_kind IS DISTINCT FROM b.transmission_kind
            OR s.engine_specs IS DISTINCT FROM b.engine_specs
            OR s.trim_lower IS DISTINCT FROM b.trim_lower
          )`;

      total += page.length;
      after = last.vin;

      if (total % 25_000 === 0) yield* Effect.logInfo("Backfilled vehicle specs", { total });
    }

    defaultCountVerified = searchTouched ? yield* verifyDefaultCount : true;

    return { vehiclesBackfilled: total, defaultCountVerified };
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        searchTouched && !defaultCountVerified
          ? verifyDefaultCount.pipe(Effect.ignore)
          : Effect.void,
      ),
    ),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const result = yield* Effect.gen(function* () {
      const patternsEnriched = yield* enrichVpicCache;
      const { vehiclesBackfilled, defaultCountVerified } = yield* backfillVehicleAndSearchSpecs;

      return { patternsEnriched, vehiclesBackfilled, defaultCountVerified };
    }).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.provide(NodeServices.layer),
    );

    yield* Effect.logInfo("VIN spec enrichment complete", result);
  }),
);
