import { multiYardSources } from "@junkyard-index/crawlers/multi-yard-source";
import { PRATT_MINIMUM_INVENTORY, PRATT_YARD } from "@junkyard-index/crawlers/pratt-yard";
import { CALTON_MINIMUM_INVENTORY, CALTON_YARD } from "@junkyard-index/crawlers/calton-yard";
import { CHESTERFIELD_YARDS } from "@junkyard-index/crawlers/chesterfield-yards";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import {
  NORTHWEST_MINIMUM_INVENTORY,
  NORTHWEST_YARD,
} from "@junkyard-index/crawlers/northwest-yard";
import { pullNSaveYards } from "@junkyard-index/crawlers/pullnsave-yards";
import {
  VINPLUS_MINIMUM_INVENTORY,
  VINPLUS_TENANTS,
} from "@junkyard-index/crawlers/vinplus-roster";
import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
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
  calton: CALTON_MINIMUM_INVENTORY,
  pratt: PRATT_MINIMUM_INVENTORY,
  northwest: NORTHWEST_MINIMUM_INVENTORY,
  partsgalore: singleCatalogSources.partsgalore.minimum,
  army: singleCatalogSources.army.minimum,
  byot: multiYardSources.byot.minimum,
  ipullupull: multiYardSources.ipullupull.minimum,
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

  if (plan.source === "wrenchapart" && accepted.size !== plan.yards.length)
    return "Wrench-A-Part requires a complete catalog from every listed yard.";

  if (
    plan.source === "vinplus" &&
    (plan.yards.length !== VINPLUS_TENANTS.length ||
      !VINPLUS_TENANTS.every((tenant) => accepted.has(tenant.yard.code)))
  )
    return "VinPlus requires one accepted census covering all seven qualified yards.";

  if (plan.source === "calton" && (plan.yards.length !== 1 || !accepted.has(CALTON_YARD.code)))
    return "Calton requires one accepted census for its Elkridge yard.";

  if (plan.source === "pratt" && (plan.yards.length !== 1 || !accepted.has(PRATT_YARD.code)))
    return "Pratt requires one accepted census for its Hoxie yard.";

  if (
    plan.source === "northwest" &&
    (plan.yards.length !== 1 || !accepted.has(NORTHWEST_YARD.code))
  )
    return "Northwest requires one accepted census for its Anchorage yard.";

  if (
    (plan.source === "partsgalore" || plan.source === "army") &&
    (plan.yards.length !== 1 || !accepted.has(singleCatalogSources[plan.source].yard.code))
  )
    return "A single-catalog source requires exactly its qualified yard.";

  if (plan.source === "byot" || plan.source === "ipullupull") {
    const { yardCodes } = multiYardSources[plan.source];

    if (plan.yards.length !== yardCodes.length || !yardCodes.every((code) => accepted.has(code)))
      return "Multi-yard census requires the complete qualified yard roster.";
  }

  if (unique < floor || unique < Math.floor(plan.priorAccepted / 2))
    return "Source census is below its absolute or previous accepted count floor.";

  if (processed < unique || total <= 0 || duplicates / total > 0.25 || rejected / total > 0.1)
    return "Source census duplicate, rejection or processing totals violate the acceptance policy.";

  if (latest !== null && plan.startedAt - latest > 30 * 86_400_000)
    return "The newest qualifying arrival in this source census is older than 30 days.";

  return null;
}
