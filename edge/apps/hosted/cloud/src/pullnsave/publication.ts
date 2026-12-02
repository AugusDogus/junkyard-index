import { replayPullNSaveArchive } from "@junkyard-index/crawlers/pullnsave-archive";
import { Effect } from "effect";
import type { CensusPart, CensusPlan } from "../publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { conflict, sourceQuality } from "../publication/source-policy.ts";

// Bind inventory, search and the publisher's retry identity to the same approved
// native receipts. Opening a plan does not expose any staged rows to buyers.
export const publishPullNSaveArchive = Effect.fnUntraced(function* (
  ...input: Parameters<typeof replayPullNSaveArchive>
) {
  return yield* publishPullNSaveCensus(yield* replayPullNSaveArchive(...input));
});

export const publishPullNSaveCensus = Effect.fnUntraced(function* (
  archive: Effect.Success<ReturnType<typeof replayPullNSaveArchive>>,
  ordinaryClock?: CensusPlan["ordinaryClock"],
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
      observed: vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })),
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
      "Pull-N-Save donor accounting does not reconcile with its native receipts.",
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

  const receipt = yield* publishSourceCensus(id);

  return {
    receipt,
    pages: archive.pages,
    selectors: archive.selectors,
    bytes: archive.bytes,
    excludedByStore: archive.excludedByStore,
    ...archive.accounting,
  };
});
