import { createHash } from "node:crypto";
import { CHESTERFIELD_YARDS } from "@junkyard-index/crawlers/chesterfield-yards";
import { Effect, Schema } from "effect";
import {
  CensusIdentity,
  CensusVehicle,
  CensusYard,
  type CensusPart,
  type CensusPlan,
} from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict } from "../publication/source-policy.ts";

const identity = {
  ...CensusIdentity.fields,
  source: Schema.Literal("chesterfield"),
  runId: Schema.String.check(Schema.isUUID(4)),
};

export const ChesterfieldRelease = Schema.Struct({
  ...identity,
  publicationSha256: CensusIdentity.fields.closureSha256,
});

const handoff = Schema.Struct({
  ...identity,
  startedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000)),
  yards: Schema.Array(CensusYard),
  vehicles: Schema.Array(CensusVehicle).check(Schema.isBetweenLength(703, 10_000)),
  presence: Schema.Array(Schema.Struct({ vin: Schema.String, locationCode: Schema.String })),
  observedVins: Schema.Array(Schema.String),
  recordsProcessed: Schema.Natural,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Natural,
});

export function prepareChesterfieldPublication(
  release: typeof ChesterfieldRelease.Type,
  bytes: Uint8Array,
) {
  return Effect.gen(function* () {
    if (createHash("sha256").update(bytes).digest("hex") !== release.publicationSha256)
      return yield* conflict(
        "Chesterfield publication bytes differ from the digest retained by the day closer.",
      );

    const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(handoff), {
      onExcessProperty: "error",
    })(new TextDecoder().decode(bytes));

    const {
      source,
      day,
      runId,
      closureSha256,
      startedAt,
      presence,
      observedVins,
      recordsRejected,
      duplicateVehicles,
    } = data;

    const seen = new Set<string>();
    const yards = new Set(data.yards.map((y) => y.code));

    if (
      day !== release.day ||
      runId !== release.runId ||
      closureSha256 !== release.closureSha256 ||
      new Date(startedAt).toISOString().slice(0, 10) !== day ||
      data.yards.length !== 3 ||
      !Object.keys(CHESTERFIELD_YARDS).every((y) => yards.has(y)) ||
      data.yards.some((y) => y.source !== source) ||
      observedVins.length !== presence.length ||
      presence.length > recordsRejected ||
      presence.some((p, i) => p.vin !== observedVins[i]) ||
      data.recordsProcessed !== data.vehicles.length + duplicateVehicles + recordsRejected
    )
      return yield* conflict(
        "Chesterfield day, donor accounting or yard roster differs from the verified handoff.",
      );

    const populated = new Set<string>();

    for (const v of data.vehicles) {
      if (v.source !== source || !yards.has(v.locationCode) || seen.has(v.vin))
        return yield* conflict(
          "Chesterfield publication contains an unknown yard or conflicting VIN owner.",
        );
      populated.add(v.locationCode);
      seen.add(v.vin);
    }

    if (populated.size !== 3)
      return yield* conflict("One or more Chesterfield yards have no published vehicles.");

    for (const p of presence) {
      if (!yards.has(p.locationCode) || seen.has(p.vin))
        return yield* conflict(
          "Rejected Chesterfield donor has an unknown yard or conflicting VIN owner.",
        );
      seen.add(p.vin);
    }

    const parts: CensusPart[] = [];

    for (let offset = 0; offset < data.vehicles.length; offset += 500) {
      const vehicles = data.vehicles.slice(offset, offset + 500);
      const observed = vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode }));
      const first = offset === 0;
      const processed = vehicles.length + (first ? recordsRejected + duplicateVehicles : 0);
      parts.push({
        ordinal: parts.length,
        yards: first ? data.yards : [],
        vehicles,
        observed: first ? [...observed, ...presence] : observed,
        processed,
        raw: processed,
        rejected: first ? recordsRejected : 0,
        reportedDuplicates: first ? duplicateVehicles : 0,
      });
    }

    const [first, ...rest] = parts;

    if (!first) return yield* conflict("Chesterfield publication contains no staging parts.");

    const manifest = {
      source,
      day,
      runId,
      closureSha256,
      startedAt,
      parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
      yards: [
        { code: CHESTERFIELD_YARDS.Richmond.code, disposition: "accepted" },
        { code: CHESTERFIELD_YARDS["Fort Lee"].code, disposition: "accepted" },
        { code: CHESTERFIELD_YARDS.Southside.code, disposition: "accepted" },
      ],
      expected: {
        raw: data.recordsProcessed,
        processed: data.recordsProcessed,
        rejected: recordsRejected,
        unique: data.vehicles.length,
        reportedDuplicates: duplicateVehicles,
      },
    } satisfies Omit<CensusPlan, "priorAccepted">;

    return { manifest, parts };
  });
}
