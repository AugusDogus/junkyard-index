import { Effect } from "effect";
import type { CensusPart, CensusPlan, CensusIdentity } from "./contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "./source.ts";
import { conflict, sourceQuality } from "./source-policy.ts";

type VerifiedCensus = CensusIdentity & {
  startedAt: number;
  yards: CensusPart["yards"];
  vehicles: CensusPart["vehicles"];
  accounting: {
    recordsProcessed: number;
    recordsExcluded: number;
    recordsRejected: number;
    duplicateVehicles: number;
  };
};

export const publishVerifiedCensus = Effect.fnUntraced(function* (
  archive: VerifiedCensus,
  ordinaryClock: CensusPlan["ordinaryClock"],
  presence: CensusPart["observed"],
) {
  const { source, day, runId, closureSha256, startedAt } = archive;
  const id = { source, day, runId, closureSha256 };

  const { recordsProcessed, recordsExcluded, recordsRejected, duplicateVehicles } =
    archive.accounting;

  const [firstYard, ...restYards] = archive.yards.map((yard) => ({
    code: yard.code,
    disposition: "accepted" as const,
  }));

  const parts: CensusPart[] = [];

  for (let start = 0; start < archive.vehicles.length; start += 500) {
    const vehicles = archive.vehicles.slice(start, start + 500);
    const first = start === 0;
    const processed = vehicles.length + (first ? recordsRejected + duplicateVehicles : 0);
    parts.push({
      ordinal: parts.length,
      yards: first ? archive.yards : [],
      vehicles,
      observed: [
        ...vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })),
        ...(first ? presence : []),
      ],
      raw: processed + (first ? recordsExcluded : 0),
      processed,
      rejected: first ? recordsRejected : 0,
      reportedDuplicates: first ? duplicateVehicles : 0,
    });
  }

  const [first, ...rest] = parts;

  if (
    !first ||
    !firstYard ||
    archive.vehicles.length + recordsRejected + recordsExcluded + duplicateVehicles !==
      recordsProcessed
  )
    return yield* conflict(
      `${source} donor accounting does not reconcile with its native receipts.`,
    );
  const yards: CensusPlan["yards"] = [firstYard, ...restYards];
  const existing = yield* readSourceCensusPlan(id);
  const priorAccepted = existing?.priorAccepted ?? (yield* scopedSourcePrior(source, yards));

  const base: CensusPlan = {
    ...id,
    startedAt,
    priorAccepted,
    parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
    yards,
    expected: {
      raw: recordsProcessed,
      processed: recordsProcessed - recordsExcluded,
      unique: archive.vehicles.length,
      rejected: recordsRejected,
      reportedDuplicates: duplicateVehicles,
    },
  };

  const plan = ordinaryClock === undefined ? base : { ...base, ordinaryClock };
  const quality = sourceQuality(plan, null);

  if (quality) return yield* conflict(quality);
  yield* openSourceCensus(plan);

  for (const part of parts) yield* stageSourceCensusPart(id, part);

  return yield* publishSourceCensus(id);
});
