import { PublishedVehicle, VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CensusIdentity, CensusYard, type CensusPlan } from "../publication/contracts.ts";
import { conflict } from "../publication/source-policy.ts";

const digest = CensusIdentity.fields.closureSha256;
const time = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

const document = Schema.Struct({
  ...CensusIdentity.fields,
  predecessor: Schema.Struct({
    runId: Schema.NonEmptyString,
    digest,
    vehicles: digest,
    departures: digest,
    yards: digest,
  }),
  decoders: Schema.Array(
    Schema.Struct({
      vin: Schema.NonEmptyString,
      year: Schema.Int,
      pattern: Schema.NonEmptyString,
      data: VinDecode,
      retry_after: Schema.NullOr(time),
      updated_at: time,
    }),
  ),
  yards: Schema.Array(
    Schema.Struct({
      code: Schema.NonEmptyString,
      name: CensusYard.fields.name,
      lng: CensusYard.fields.lng,
      updatedAt: time,
      inventoryUrl: Schema.NullOr(Schema.String),
    }),
  ),
  departures: Schema.Array(Schema.Struct({ vin: Schema.NonEmptyString, recordedAt: time })),
});

export const witnessByteLimit = 2 * 1024 * 1024;

export const readHollanderWitness = Effect.fnUntraced(function* (
  plan: CensusPlan,
  bytes: Uint8Array,
) {
  if (bytes.length > witnessByteLimit || digestBytes(bytes) !== plan.hollanderWitnessSha256)
    return yield* conflict("The historical Hollander witness differs from the pinned archive.");

  const w = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(document))(
    new TextDecoder().decode(bytes),
    { onExcessProperty: "error" },
  );

  const clock = plan.ordinaryClock;
  const codes = new Set(plan.yards.filter((y) => y.disposition === "accepted").map((y) => y.code));
  const nextDay = Date.parse(plan.day + "T00:00:00Z") + 86_400_000;

  if (
    plan.source !== "hollanderstores" ||
    w.source !== plan.source ||
    w.day !== plan.day ||
    w.runId !== plan.runId ||
    w.closureSha256 !== plan.closureSha256 ||
    !clock ||
    w.yards.length !== codes.size ||
    !w.yards.every(
      (y) =>
        codes.delete(y.code) && y.updatedAt >= plan.startedAt && y.updatedAt <= clock.publishedAt,
    ) ||
    new Set(w.decoders.map((d) => d.pattern)).size !== w.decoders.length ||
    w.decoders.some(
      (d) =>
        PublishedVehicle.pattern(d.vin, d.year) !== d.pattern ||
        d.updated_at > clock.commitStartedAt,
    ) ||
    new Set(w.departures.map((d) => d.vin)).size !== w.departures.length ||
    w.departures.some((d) => d.recordedAt < clock.commitStartedAt || d.recordedAt >= nextDay)
  )
    return yield* conflict(
      "Historical Hollander identities, yard roster or witnessed clocks differ from the ordinary publication.",
    );

  return w;
});

type Witness = typeof document.Type;

export const prepareHollanderWitness = Effect.fnUntraced(function* (
  w: Witness,
  prior: { readonly runId: string; readonly digest: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const source = w.source;

  if (prior.runId !== w.predecessor.runId || prior.digest !== w.predecessor.digest)
    return yield* conflict("The Hollander source predecessor differs from the archived run.");

  // Hash fixed-size row digests in primary-key order, using the PostgreSQL storage representation.
  const [p] = yield* sql<{ vehicles: string; departures: string; yards: string }>`SELECT
    (SELECT encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(to_jsonb(v)::text,'UTF8')),'hex'),'' ORDER BY vin COLLATE "C"),''),'UTF8')),'hex') FROM inventory.vehicle v WHERE source=${source}) AS vehicles,
    (SELECT encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(to_jsonb(d)::text,'UTF8')),'hex'),'' ORDER BY vin COLLATE "C",departed_at),''),'UTF8')),'hex') FROM inventory.vehicle_departure d WHERE source=${source}) AS departures,
    (SELECT encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(to_jsonb(y)::text,'UTF8')),'hex'),'' ORDER BY code COLLATE "C"),''),'UTF8')),'hex') FROM inventory.yard y WHERE source=${source}) AS yards`;

  if (
    !p ||
    p.vehicles !== w.predecessor.vehicles ||
    p.departures !== w.predecessor.departures ||
    p.yards !== w.predecessor.yards
  )
    return yield* conflict(
      "Stored Hollander inventory, departures or yards differ from the verified predecessor.",
    );

  const foreign =
    yield* sql`SELECT 1 FROM inventory.source_census_observation o JOIN inventory.vehicle v USING(vin)
    WHERE (o.source,o.day,o.run_id)=(${source},${w.day}::date,${w.runId}) AND v.source<>${source} LIMIT 1`;

  if (foreign.length)
    return yield* conflict("An incoming Hollander VIN has a different stored source owner.");

  const records = sql`jsonb_to_recordset(${JSON.stringify(w.decoders)}::jsonb)
    AS d(vin text,year int,pattern text,data jsonb,retry_after bigint,updated_at bigint)`;

  const conflicts =
    yield* sql`SELECT 1 FROM ${records} LEFT JOIN inventory.vin_decode_cache c USING(pattern)
    WHERE (c.pattern IS NOT NULL AND (c.data,c.retry_after,c.updated_at) IS DISTINCT FROM (d.data,d.retry_after,d.updated_at))
    OR NOT EXISTS (SELECT FROM inventory.source_census_vehicle v WHERE (v.source,v.day,v.run_id,v.vin)=(${source},${w.day}::date,${w.runId},d.vin) AND (v.data->>'year')::int=d.year) LIMIT 1`;

  if (conflicts.length)
    return yield* conflict(
      "A historical VIN decoder conflicts with its staged listing or its stored entry.",
    );
  yield* sql`INSERT INTO inventory.vin_decode_cache(pattern,data,retry_after,updated_at)
    SELECT pattern,data,retry_after,updated_at FROM ${records} ON CONFLICT(pattern) DO NOTHING`;
});

export const applyHollanderWitness = Effect.fnUntraced(function* (w: Witness, claim: number) {
  const sql = yield* SqlClient.SqlClient;
  const departures = sql`jsonb_to_recordset(${JSON.stringify(w.departures)}::jsonb) AS r(vin text,"recordedAt" bigint)`;

  const missing = yield* sql`SELECT 1 FROM inventory.vehicle_departure d WHERE source=${w.source}
    AND departed_at=${claim} AND NOT EXISTS (SELECT FROM ${departures} WHERE r.vin=d.vin) LIMIT 1`;

  const fixed =
    yield* sql`UPDATE inventory.vehicle_departure d SET recorded_at=r."recordedAt" FROM ${departures}
    WHERE (d.source,d.vin,d.departed_at,d.recorded_at)=(${w.source},r.vin,${claim},${claim}) RETURNING 1`;

  if (missing.length || fixed.length !== w.departures.length)
    return yield* conflict("New Hollander departures differ from the witnessed backstop records.");

  const updated =
    yield* sql`UPDATE inventory.yard y SET (name,lng,updated_at)=(r.name,r.lng,r."updatedAt")
    FROM jsonb_to_recordset(${JSON.stringify(w.yards)}::jsonb) AS r(code text,name text,lng float8,"updatedAt" bigint,"inventoryUrl" text)
    WHERE (y.source,y.code,y.updated_at)=(${w.source},r.code,${claim})
    AND EXISTS (SELECT FROM inventory.vehicle v WHERE (v.source,v.location_code)=(y.source,y.code)
      AND v.missing_since_at IS NULL AND v.details_url IS NOT DISTINCT FROM r."inventoryUrl") RETURNING 1`;

  if (updated.length !== w.yards.length)
    return yield* conflict("A Hollander yard or its witnessed representative listing is missing.");

  return new Map(w.yards.map((y) => [y.code, y.inventoryUrl]));
});
