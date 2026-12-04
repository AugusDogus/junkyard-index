import {
  type ArioOrdinaryRelease,
  arioScopedCodes,
  replayArioOrdinary,
} from "@junkyard-index/crawlers/autorecycler-ordinary";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { CensusIdentity, CensusPart, CensusPlan } from "../publication/contracts.ts";
import {
  censusPartDigest,
  previousSourceYardCounts,
  scopedSourcePrior,
} from "../publication/source.ts";
import { conflict } from "../publication/source-policy.ts";

export const arioPublicationIdentity = (release: ArioOrdinaryRelease): CensusIdentity => ({
  source: "autorecycler",
  day: release.day,
  runId: release.runId,
  closureSha256: release.manifest,
});

export function prepareArioOrdinaryPublication(
  release: ArioOrdinaryRelease,
  replay: Effect.Success<ReturnType<typeof replayArioOrdinary>>,
) {
  return Effect.gen(function* () {
    const { commitStartedAt, publishedAt } = replay.oracle;

    if (commitStartedAt === undefined)
      return yield* conflict(
        "Reseal the accepted Ario run with --publication-clock before publishing. Its archive lacks the ordinary commit claim.",
      );

    const sql = yield* SqlClient.SqlClient;

    const prior = new Map(
      (yield* previousSourceYardCounts("autorecycler")).map(({ code, accepted }) => [
        code,
        accepted,
      ]),
    );

    const existing = yield* sql<{ code: string }>`
      SELECT code FROM inventory.yard WHERE source='autorecycler'
    `;

    const enabled = new Set(arioScopedCodes);
    const held = new Set([...prior.keys(), ...existing.map(({ code }) => code)]);
    const [first, ...rest] = arioScopedCodes;

    if (!first) return yield* conflict("The Ario ordinary pilot roster is empty.");

    const dispositions: CensusPlan["yards"] = [
      { code: first, disposition: "accepted" },
      ...rest.map((code) => ({ code, disposition: "accepted" as const })),
      ...[...held]
        .sort()
        .flatMap((code) =>
          enabled.has(code) ? [] : [{ code, disposition: "preserved" as const }],
        ),
    ];

    const scoped = yield* scopedSourcePrior("autorecycler", dispositions);

    const parts: CensusPart[] = [];

    for (const result of replay.yards) {
      const { code, config, geo, vehicles, duplicates, rejected } = result;
      const previous = prior.get(code);

      if (!previous || vehicles.length < Math.ceil(previous / 2))
        return yield* conflict(
          "Ario scoped yard is below its sealed prior inventory floor: " + code,
        );

      for (let offset = 0; offset < vehicles.length; offset += 500) {
        const batch = vehicles.slice(offset, offset + 500);
        const first = offset === 0;
        const rows = batch.length + (first ? rejected + duplicates : 0);
        parts.push({
          ordinal: parts.length,
          yards: first
            ? [
                {
                  source: "autorecycler",
                  code,
                  name: geo.locationName,
                  operator: null,
                  address: "locationOverride" in config ? config.locationOverride.address : null,
                  city: geo.locationCity,
                  state: geo.stateAbbr,
                  postalCode: null,
                  lat: geo.lat,
                  lng: geo.lng,
                  websiteUrl: "https://ario.autorecycler.io/yard/" + config.slug,
                  phone: null,
                  email: null,
                },
              ]
            : [],
          vehicles: batch,
          observed: batch.map(({ vin, locationCode }) => ({ vin, locationCode })),
          raw: rows,
          processed: rows,
          rejected: first ? rejected : 0,
          reportedDuplicates: first ? duplicates : 0,
        });
      }
    }

    const [head, ...tail] = parts;

    if (!head) return yield* conflict("No qualified Ario ordinary census parts.");

    const processed = parts.reduce((sum, part) => sum + part.processed, 0);

    const plan = {
      ...arioPublicationIdentity(release),
      startedAt: replay.oracle.startedAt,
      ordinaryClock: { commitStartedAt, publishedAt },
      priorAccepted: scoped,
      parts: [censusPartDigest(head), ...tail.map(censusPartDigest)],
      yards: dispositions,
      expected: {
        raw: processed,
        processed,
        rejected: parts.reduce((sum, part) => sum + part.rejected, 0),
        unique: parts.reduce((sum, part) => sum + part.vehicles.length, 0),
        reportedDuplicates: replay.yards.reduce((sum, result) => sum + result.duplicates, 0),
      },
    } satisfies CensusPlan;

    return { plan, parts };
  });
}
