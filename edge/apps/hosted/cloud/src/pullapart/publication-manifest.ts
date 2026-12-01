import { createHash } from "node:crypto";
import { PullapartYardClosure } from "@junkyard-index/crawlers/pullapart-closure";
import { Effect, Schema } from "effect";
import { CensusPart } from "../publication/contracts.ts";
import { pullapartYardIds } from "./workflow-roster.ts";
import { dayId, PullapartRun, workflowError } from "./workflow-run.ts";

const id = Schema.NonEmptyString;
const natural = Schema.Natural;
const checksum = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const yard = Schema.Struct({
  source: Schema.Literal("pullapart"),
  code: id,
  name: id,
  operator: Schema.Literals(["Pull-A-Part", "U-Pull-&-Pay"]),
  address: Schema.String,
  city: Schema.String,
  state: Schema.String,
  postalCode: Schema.String,
  websiteUrl: Schema.Null,
  phone: Schema.String,
  email: Schema.Null,
  lat: Schema.Null,
  lng: Schema.Null,
});

export const PullapartYardArtifact = Schema.Struct({ yard, closure: PullapartYardClosure });

export type PullapartYardArtifact = typeof PullapartYardArtifact.Type;

export const PullapartManifestEntry = Schema.Struct({
  runId: id,
  rosterDigest: checksum,
  locationId: Schema.Int,
  digest: checksum,
  vehicles: natural,
});

export type PullapartManifestEntry = typeof PullapartManifestEntry.Type;

export const fingerprint = (value: Schema.Json) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const verifiedManifest = Effect.fnUntraced(function* (
  run: PullapartRun,
  input: readonly PullapartManifestEntry[],
) {
  const checked = yield* Schema.decodeUnknownEffect(PullapartRun)(run);
  const manifest = yield* Schema.decodeUnknownEffect(Schema.Array(PullapartManifestEntry))(input);

  if (
    checked.runId !== dayId(checked) ||
    !Number.isSafeInteger(checked.startedAt) ||
    !Number.isFinite(new Date(checked.startedAt).getTime()) ||
    new Date(checked.startedAt).toISOString().slice(0, 10) !== checked.day ||
    manifest.length !== pullapartYardIds.length ||
    manifest.some(
      (entry, i) =>
        entry.locationId !== pullapartYardIds[i] ||
        entry.runId !== checked.runId ||
        entry.rosterDigest !== checked.rosterDigest,
    )
  )
    return yield* workflowError(
      "Pull-A-Part requires all 35 signed yard closures from one ordered directory and run.",
    );

  return manifest;
});

export const yardParts = Effect.fnUntraced(function* (
  entry: PullapartManifestEntry,
  artifact: PullapartYardArtifact,
  firstOrdinal: number,
) {
  const { yard, closure } = yield* Schema.decodeUnknownEffect(PullapartYardArtifact)(artifact);
  const { vehicles, makeIds } = closure;

  if (
    closure.runId !== entry.runId ||
    closure.locationId !== entry.locationId ||
    yard.code !== String(entry.locationId) ||
    vehicles.length !== entry.vehicles ||
    (vehicles.length > 0 && !makeIds.length) ||
    makeIds.some((m, i) => !Number.isSafeInteger(m) || m <= 0 || m <= (makeIds[i - 1] ?? 0)) ||
    vehicles.some((v) => v.locationCode !== yard.code || !v.vin.trim() || v.vin !== v.vin.trim())
  )
    return yield* workflowError(
      "The sealed Pull-A-Part make roster, yard or ordered VIN membership differs from its manifest.",
    );

  const parts: CensusPart[] = [];

  for (let start = 0; start < Math.max(1, vehicles.length); start += 1000) {
    const page = vehicles.slice(start, start + 1000);
    parts.push(
      yield* Schema.decodeUnknownEffect(CensusPart)({
        ordinal: firstOrdinal + parts.length,
        yards: start === 0 ? [yard] : [],
        vehicles: page,
        observed: page.map((v) => ({ vin: v.vin, locationCode: yard.code })),
        raw: page.length,
        processed: page.length,
        rejected: 0,
      }),
    );
  }

  return parts;
});
