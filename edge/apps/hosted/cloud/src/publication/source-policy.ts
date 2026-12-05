import { ALSAUTO_MINIMUM_INVENTORY, ALSAUTO_YARD } from "@junkyard-index/crawlers/alsauto-archive";
import { modelCensusSources } from "@junkyard-index/crawlers/model-census-source";
import { CHESTERFIELD_YARDS } from "@junkyard-index/crawlers/chesterfield-yards";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { pullNSaveYards } from "@junkyard-index/crawlers/pullnsave-yards";
import {
  VINPLUS_MINIMUM_INVENTORY,
  VINPLUS_TENANTS,
} from "@junkyard-index/crawlers/vinplus-roster";
import { Schema } from "effect";
import type { CensusSource, CensusPlan } from "./contracts.ts";

class SourceCensusConflict extends Schema.TaggedError<SourceCensusConflict>()(
  "SourceCensusConflict",
  { message: Schema.String },
) {}

export const conflict = (message: string) => new SourceCensusConflict({ message });

const sourceFloors = {
  chesterfield: 703,
  wrenchapart: 9_000,
  row52: 10_000,
  pyp: 5_000,
  pullapart: 5_000,
  pullnsave: 5_000,
  hollanderstores: 25_359,
  vinplus: VINPLUS_MINIMUM_INVENTORY,
  alsauto: ALSAUTO_MINIMUM_INVENTORY,
  littleton: 359,
  central: modelCensusSources.central.minimum,
  aviation: modelCensusSources.aviation.minimum,
  scotts: modelCensusSources.scotts.minimum,
  jimsimport: modelCensusSources.jimsimport.minimum,
  oem: modelCensusSources.oem.minimum,
  denton: modelCensusSources.denton.minimum,
  citymotors: modelCensusSources.citymotors.minimum,
  six03: modelCensusSources.six03.minimum,
} satisfies Record<typeof CensusSource.Type, number>;

export function sourceQuality(plan: CensusPlan, latest: number | null) {
  const {
    expected: { processed, unique, rejected },
  } = plan;

  const duplicates = Math.max(plan.expected.reportedDuplicates ?? 0, processed - unique - rejected);
  const total = unique + duplicates + rejected;

  const accepted = new Set(
    plan.yards.filter((y) => y.disposition === "accepted").map((y) => y.code),
  );

  const floor =
    plan.source === "hollanderstores"
      ? HOLLANDER_YARDS.reduce((sum, yard) => sum + (accepted.has(yard.code) ? yard.minimum : 0), 0)
      : sourceFloors[plan.source];

  if (
    !accepted.size ||
    (plan.source === "hollanderstores" &&
      (plan.yards.length !== HOLLANDER_YARDS.length ||
        HOLLANDER_YARDS.some((y) => !plan.yards.some((v) => v.code === y.code))))
  )
    return "The source closure lacks a complete qualified publishing-yard roster.";

  if (
    plan.source === "chesterfield" &&
    (plan.yards.length !== 3 ||
      !Object.keys(CHESTERFIELD_YARDS).every((code) => accepted.has(code)))
  )
    return "Chesterfield requires an accepted census from Richmond, Fort Lee and Southside.";

  if (
    plan.source === "pullnsave" &&
    (plan.yards.length !== pullNSaveYards.length ||
      pullNSaveYards.some(({ yard }) => !accepted.has(yard.code)))
  )
    return "Pull-N-Save requires a complete census for its eight reviewed yards.";

  if (plan.source === "alsauto" && (plan.yards.length !== 1 || !accepted.has(ALSAUTO_YARD.code)))
    return "Al's requires an accepted census for Franklin.";

  if (plan.source === "wrenchapart" && accepted.size !== plan.yards.length)
    return "Wrench-A-Part requires a complete catalog from every listed yard.";

  if (
    plan.source === "vinplus" &&
    (plan.yards.length !== VINPLUS_TENANTS.length ||
      !VINPLUS_TENANTS.every((tenant) => accepted.has(tenant.yard.code)))
  )
    return "VinPlus requires one accepted census covering all seven qualified yards.";

  if (
    (plan.source === "central" ||
      plan.source === "aviation" ||
      plan.source === "scotts" ||
      plan.source === "jimsimport" ||
      plan.source === "oem" ||
      plan.source === "denton" ||
      plan.source === "citymotors" ||
      plan.source === "six03") &&
    (plan.yards.length !== 1 || !accepted.has(modelCensusSources[plan.source].yard.code))
  )
    return "An ordinary model census requires its exact qualified physical yard.";

  if (plan.source === "littleton" && (plan.yards.length !== 1 || !accepted.has("littleton")))
    return "Littleton requires one accepted census for its physical yard.";

  if (unique < floor || unique < Math.floor(plan.priorAccepted / 2))
    return "Source census is below its absolute or previous accepted count floor.";

  if (processed < unique || total <= 0 || duplicates / total > 0.25 || rejected / total > 0.1)
    return "Source census duplicate, rejection or processing totals violate the acceptance policy.";

  if (plan.source === "alsauto") {
    if (
      latest === null ||
      latest > plan.startedAt + 86_400_000 ||
      plan.startedAt - latest > 61 * 86_400_000
    )
      return "Al's newest acquisition violates its ordinary freshness limit.";

    return null;
  }

  const maxDays = plan.source === "aviation" ? 60 : 30;

  if (latest !== null && plan.startedAt - latest > maxDays * 86_400_000)
    return (
      "The newest qualifying arrival in this source census is older than " + maxDays + " days."
    );

  return null;
}
