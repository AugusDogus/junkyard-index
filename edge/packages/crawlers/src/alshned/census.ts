import { Effect, Schema } from "effect";
import type { Donor } from "./donor.ts";
import { assessDonor } from "./assessment.ts";
import { ALSHNED_YARD } from "./yard.ts";

export class RejectedCensus extends Schema.TaggedError<RejectedCensus>()("RejectedCensus", {
  message: Schema.String,
}) {}

function collect(donors: readonly Donor[]) {
  const assessments = donors.map(assessDonor);
  const signatures = new Map<string, string>();
  const conflicts = new Set<string>();

  for (const assessment of assessments) {
    for (const vin of assessment.observedVins) {
      const prior = signatures.get(vin);

      if (prior !== undefined && prior !== assessment.signature) conflicts.add(vin);
      else signatures.set(vin, assessment.signature);
    }
  }

  const vehicles = new Map<
    string,
    Extract<ReturnType<typeof assessDonor>, { status: "accepted" }>["vehicle"]
  >();

  const rejections: { handle: string; reasons: string[] }[] = [];
  let duplicateVehicles = 0;
  let recordsExcluded = 0;
  const observedVins = new Set<string>();

  for (const a of assessments) {
    const conflict = a.observedVins.some((v) => conflicts.has(v));

    if (a.status === "excluded" && !conflict) {
      recordsExcluded++;
      continue;
    }

    for (const vin of a.observedVins) observedVins.add(vin);

    if (a.status !== "accepted" || conflict)
      rejections.push({
        handle: a.donor.card.handle,
        reasons: [
          ...(a.status === "rejected" ? a.reasons : []),
          ...(conflict ? ["conflicting-native-identity-claims"] : []),
        ],
      });
    else if (vehicles.has(a.vehicle.vin)) duplicateVehicles++;
    else vehicles.set(a.vehicle.vin, a.vehicle);
  }

  return {
    vehicles: [...vehicles.values()],
    accounting: {
      recordsProcessed: donors.length,
      recordsRejected: rejections.length,
      recordsExcluded,
      duplicateVehicles,
    },
    rejections,
    observedVins: [...observedVins].sort(),
    yards: [ALSHNED_YARD],
  };
}

export function verifyBristolQuality(
  accepted: number,
  accounting: ReturnType<typeof collect>["accounting"],
  previous: number | null,
) {
  const { recordsProcessed, recordsExcluded, recordsRejected, duplicateVehicles } = accounting;

  const active = recordsProcessed - recordsExcluded;

  if (
    accepted < 13 ||
    accepted !== active - recordsRejected - duplicateVehicles ||
    recordsRejected > active * 0.1 ||
    duplicateVehicles > active * 0.25 ||
    (previous !== null && accepted < previous * 0.5)
  ) {
    return Effect.fail(
      new RejectedCensus({
        message: `Bristol quality gate failed with ${accepted} accepted, ${active} active, ${recordsRejected} rejected, ${duplicateVehicles} duplicates and ${previous ?? "no"} previous vehicles. Retain the last accepted inventory.`,
      }),
    );
  }

  return Effect.void;
}

export function acceptCensus(donors: readonly Donor[], previous: number | null) {
  const census = collect(donors);

  return verifyBristolQuality(census.vehicles.length, census.accounting, previous).pipe(
    Effect.as(census),
  );
}
