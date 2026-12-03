import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { Schema } from "effect";
import type { CensusSource, CensusPlan } from "./contracts.ts";

class SourceCensusConflict extends Schema.TaggedError<SourceCensusConflict>()(
  "SourceCensusConflict",
  { message: Schema.String },
) {}

export const conflict = (message: string) => new SourceCensusConflict({ message });

const sourceFloors = {
  row52: 10_000,
  pyp: 5_000,
  pullapart: 5_000,
  hollanderstores: 25_359,
  partsgalore: singleCatalogSources.partsgalore.minimum,
  army: singleCatalogSources.army.minimum,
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
    (plan.source === "partsgalore" || plan.source === "army") &&
    (plan.yards.length !== 1 || !accepted.has(singleCatalogSources[plan.source].yard.code))
  )
    return "A single-catalog source requires exactly its qualified yard.";

  if (unique < floor || unique < Math.floor(plan.priorAccepted / 2))
    return "Source census is below its absolute or previous accepted count floor.";

  if (processed < unique || total <= 0 || duplicates / total > 0.25 || rejected / total > 0.1)
    return "Source census duplicate, rejection or processing totals violate the acceptance policy.";

  if (latest !== null && plan.startedAt - latest > 30 * 86_400_000)
    return "The newest qualifying arrival in this source census is older than 30 days.";

  return null;
}
