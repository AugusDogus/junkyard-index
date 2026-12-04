import { replayPublicVinplusArchive } from "@junkyard-index/crawlers/vinplus-public-archive";
import { Effect } from "effect";
import type { CensusPart } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/source.ts";
import { conflict } from "../publication/source-policy.ts";

export const preparePublicVinplusPublication = Effect.fnUntraced(function* (
  ...input: Parameters<typeof replayPublicVinplusArchive>
) {
  const { vehicles, yards, presence, observedVins, accounting, startedAt, ordinaryClock } =
    yield* replayPublicVinplusArchive(...input);

  const [release] = input;
  const [yard, ...otherYards] = yards;

  if (!yard) return yield* conflict("Public VinPlus census lacks its qualified publishing yard.");

  const {
    processed: recordsProcessed,
    rejected: recordsRejected,
    duplicates: duplicateVehicles,
  } = accounting;

  const parts: CensusPart[] = [];

  for (let offset = 0; offset < vehicles.length; offset += 500) {
    const rows = vehicles.slice(offset, offset + 500);
    const observed = rows.map(({ vin, locationCode }) => ({ vin, locationCode }));

    if (offset === 0) observed.push(...presence);
    const processed = rows.length + (offset === 0 ? recordsRejected + duplicateVehicles : 0);

    parts.push({
      ordinal: parts.length,
      yards: offset === 0 ? yards : [],
      vehicles: rows,
      observed,
      raw: processed,
      processed,
      rejected: offset === 0 ? recordsRejected : 0,
      reportedDuplicates: offset === 0 ? duplicateVehicles : 0,
    });
  }

  const [first, ...rest] = parts;

  if (!first) return yield* conflict("Public VinPlus census contains no eligible inventory.");

  const accepted = ({ code }: { code: string }) => ({ code, disposition: "accepted" as const });

  const plan = {
    ...release,
    startedAt,
    ordinaryClock,
    parts: [censusPartDigest(first), ...rest.map(censusPartDigest)] as const,
    yards: [accepted(yard), ...otherYards.map(accepted)] as const,
    expected: {
      raw: recordsProcessed,
      processed: recordsProcessed,
      rejected: recordsRejected,
      unique: vehicles.length,
      reportedDuplicates: duplicateVehicles,
    },
  };

  return {
    parts,
    plan: release.source === "pipes" ? { ...plan, explicitlyObservedVins: observedVins } : plan,
  };
});
