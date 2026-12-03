import { WEBERBROTHERS_YARD } from "@junkyard-index/crawlers/weberbrothers-yard";
import { Effect } from "effect";
import type { CensusPart, CensusPlan } from "../publication/contracts.ts";
import { conflict, sourceQuality } from "../publication/source-policy.ts";
import {
  censusPartDigest,
  openSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
} from "../publication/source.ts";
import type {
  replayWeberbrothersDay,
  WeberbrothersManifest,
  WeberbrothersRelease,
} from "./archive.ts";

type Replay = Effect.Success<ReturnType<typeof replayWeberbrothersDay>["finish"]>;

export const prepareWeberbrothersPublication = Effect.fnUntraced(function* (
  release: WeberbrothersRelease,
  manifest: WeberbrothersManifest,
  replay: Replay,
) {
  const { startedAt, ordinaryClock } = manifest;
  const { vehicles, observedVins, accounting } = replay;
  const { recordsProcessed, recordsRejected, duplicateVehicles } = accounting;
  const yard = WEBERBROTHERS_YARD;
  const yards: CensusPlan["yards"] = [{ code: yard.code, disposition: "accepted" }];
  const parts: CensusPart[] = [];

  for (let offset = 0; offset < vehicles.length; offset += 500) {
    const rows = vehicles.slice(offset, offset + 500);
    const first = offset === 0;
    const processed = rows.length + (first ? recordsRejected + duplicateVehicles : 0);
    const observed = [...new Set([...rows.map(({ vin }) => vin), ...(first ? observedVins : [])])];
    parts.push({
      ordinal: parts.length,
      yards: first ? [yard] : [],
      vehicles: rows,
      observed: observed.map((vin) => ({ vin, locationCode: yard.code })),
      raw: processed,
      processed,
      rejected: first ? recordsRejected : 0,
      reportedDuplicates: first ? duplicateVehicles : 0,
    });
  }

  const [first, ...rest] = parts;

  if (!first || vehicles.length + recordsRejected + duplicateVehicles !== recordsProcessed)
    return yield* conflict("Weber Brothers ordinary donor accounting does not reconcile.");

  const plan: Omit<CensusPlan, "priorAccepted"> = {
    ...release,
    startedAt,
    ordinaryClock,
    yards,
    parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
    expected: {
      raw: recordsProcessed,
      processed: recordsProcessed,
      unique: vehicles.length,
      rejected: recordsRejected,
      reportedDuplicates: duplicateVehicles,
    },
  };

  return { plan, parts };
});

export const openWeberbrothersPublication = Effect.fnUntraced(function* (
  manifest: Omit<CensusPlan, "priorAccepted">,
) {
  const existing = yield* readSourceCensusPlan(manifest);

  const priorAccepted =
    existing?.priorAccepted ?? (yield* scopedSourcePrior(manifest.source, manifest.yards));

  const plan = { ...manifest, priorAccepted };
  const quality = sourceQuality(plan, null);

  if (quality) return yield* conflict(quality);

  return yield* openSourceCensus(plan);
});
