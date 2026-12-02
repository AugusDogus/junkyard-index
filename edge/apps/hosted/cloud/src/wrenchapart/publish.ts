import {
  walkWrenchApart,
  WrenchApartResponses,
  type WrenchApartYardCensus,
} from "@junkyard-index/crawlers/wrenchapart-census";
import { Effect, Schema } from "effect";
import { CensusIdentity, CensusPlan, type CensusPart } from "../publication/contracts.ts";
import { conflict } from "../publication/source-policy.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";

export const WrenchApartManifest = Schema.Struct({
  source: Schema.Literal("wrenchapart"),
  day: CensusIdentity.fields.day,
  runId: CensusIdentity.fields.runId,
  startedAt: CensusPlan.fields.startedAt,
  responses: WrenchApartResponses,
  ordinary: Schema.optionalKey(
    Schema.Struct({
      ...CensusPlan.fields.ordinaryClock.schema.fields,
      uniqueVehicles: CensusPlan.fields.expected.fields.unique,
      vinYardSha256: CensusIdentity.fields.closureSha256,
    }),
  ),
});

function* yardParts(census: WrenchApartYardCensus, ordinal: number): Generator<CensusPart> {
  const { yard, rejected, duplicates } = census;

  for (let offset = 0; offset < census.vehicles.length; offset += 1000) {
    const vehicles = census.vehicles.slice(offset, offset + 1000);
    const first = offset === 0;
    const processed = vehicles.length + (first ? rejected + duplicates : 0);

    yield {
      ordinal: ordinal++,
      yards: first ? [yard] : [],
      vehicles,
      observed: vehicles.map(({ vin }) => ({ vin, locationCode: yard.code })),
      raw: processed,
      processed,
      rejected: first ? rejected : 0,
      reportedDuplicates: first ? duplicates : 0,
    };
  }
}

/** Publish the supplied manifest using the digest retained by the day closer. */
export const publishWrenchApartArchive = Effect.fnUntraced(function* (
  manifestJson: string,
  closureSha256: string,
) {
  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(WrenchApartManifest))(
    manifestJson,
    {
      onExcessProperty: "error",
    },
  );

  if (censusPartDigest(manifest) !== closureSha256)
    return yield* conflict("The Wrench-A-Part response manifest differs from the sealed day.");

  const { source, day, runId, startedAt, responses } = manifest;
  const identity = { source, day, runId, closureSha256 };
  const yards: CensusPlan["yards"][number][] = [];
  const hashes: string[] = [];
  const owners = new Map<string, string>();
  const totals = { raw: 0, rejected: 0, reportedDuplicates: 0 };

  // Verify the whole census before opening a run. Keep one yard in memory and
  // re-read sealed bodies for staging so a large yard never becomes a Workflow result.
  yield* walkWrenchApart(responses, (census) =>
    Effect.sync(() => {
      yards.push({ code: census.yard.code, disposition: "accepted" });
      totals.raw += census.raw;
      totals.rejected += census.rejected;
      totals.reportedDuplicates += census.duplicates;

      for (const part of yardParts(census, hashes.length)) {
        hashes.push(censusPartDigest(part));

        for (const { vin, locationCode } of part.vehicles)
          if (!owners.has(vin)) owners.set(vin, locationCode);
      }
    }),
  );

  const { ordinary } = manifest;

  if (
    ordinary &&
    (owners.size !== ordinary.uniqueVehicles ||
      censusPartDigest([...owners].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) !==
        ordinary.vinYardSha256)
  )
    return yield* conflict(
      "Wrench-A-Part native VIN and yard membership differs from the accepted ordinary source run.",
    );

  const roster = yield* Schema.decodeUnknownEffect(CensusPlan.fields.yards)(yards);
  const existing = yield* readSourceCensusPlan(identity);
  const priorAccepted = existing?.priorAccepted ?? (yield* scopedSourcePrior(source, roster));

  const base = {
    ...identity,
    startedAt,
    expected: { ...totals, processed: totals.raw, unique: owners.size },
    yards: roster,
    priorAccepted,
    parts: hashes,
  };

  const plan = yield* Schema.decodeUnknownEffect(CensusPlan)(
    ordinary
      ? {
          ...base,
          ordinaryClock: {
            commitStartedAt: ordinary.commitStartedAt,
            publishedAt: ordinary.publishedAt,
          },
        }
      : base,
  );

  yield* openSourceCensus(plan);

  let ordinal = 0;

  yield* walkWrenchApart(responses, (census) =>
    Effect.gen(function* () {
      for (const part of yardParts(census, ordinal)) {
        yield* stageSourceCensusPart(identity, part);
        ordinal++;
      }
    }),
  );

  return yield* publishSourceCensus(identity);
});
