import { Context, Effect, Schema } from "effect";
import { ordinarySha256 } from "../ordinary-document.ts";
import { parseTritownContext, parseTritownPage } from "./parser.ts";
import { tritownPagePath } from "./target.ts";
import { transformTritownRecord } from "./vehicle.ts";
import { TRITOWN_ORIGIN, TRITOWN_YARD, TRITOWN_MINIMUM_INVENTORY } from "./yard.ts";

export class TritownError extends Schema.TaggedError<TritownError>()("TritownError", {
  operation: Schema.String,
  message: Schema.String,
}) {}

export class TritownDocuments extends Context.Service<
  TritownDocuments,
  {
    read: (url: string, ordinal: number) => Effect.Effect<Uint8Array, TritownError>;
  }
>()("@junkyard-index/TritownDocuments") {}

const invalid = (operation: string, message: string) => new TritownError({ operation, message });

const parse = <A>(operation: string, decode: () => A) =>
  Effect.try({
    try: decode,
    catch: () =>
      invalid(operation, "The retained TriTown response differs from the required catalog format."),
  });

type Vehicle = Extract<
  ReturnType<typeof transformTritownRecord>,
  { status: "available" }
>["vehicle"];

export function runTritownCensus(
  previousAcceptedCount: number | null,
  pagesPerChunk: number | readonly number[] = 16,
) {
  return Effect.gen(function* () {
    const previous = yield* Schema.decodeUnknownEffect(Schema.NullOr(Schema.Natural))(
      previousAcceptedCount,
    );

    const size = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }));

    const plan = yield* Schema.decodeUnknownEffect(
      Schema.Union([size, Schema.NonEmptyArray(size).check(Schema.isMaxLength(2000))]),
    )(pagesPerChunk);

    const documents = yield* TritownDocuments;
    const seenVins = new Set<string>();
    const seenUrls = new Set<string>();
    const hashes = new Set<string>();
    const vehicles: Vehicle[] = [];
    const observedVins: string[] = [];

    const checkpoints: {
      pagesBefore: number;
      pagesAfter: number;
      afterSha256: string;
      snapshotSha256: string;
    }[] = [];

    let requests = 0;
    let bytes = 0;
    let rejected = 0;
    let pages = 0;
    let lastPage: number | null = null;
    let catalogMakes: readonly string[] | undefined;

    const read = Effect.fnUntraced(function* (url: string, operation: string) {
      const raw = yield* documents.read(url, requests);

      if (raw.length === 0 || raw.length > 4 * 1024 * 1024)
        return yield* invalid(
          operation,
          "The original response is empty or exceeds the ordinary 4 MiB reader limit.",
        );
      requests++;
      bytes += raw.length;

      return yield* parse(operation, () => new TextDecoder("utf-8", { fatal: true }).decode(raw));
    });

    do {
      const chunkSize = Array.isArray(plan) ? plan[checkpoints.length] : plan;

      if (chunkSize === undefined)
        return yield* invalid(
          "source graph",
          "The native directory continues past the supplied chunk boundaries.",
        );
      const directory = yield* read(TRITOWN_ORIGIN + "/cars/", "yard directory");
      const { makes, nonce } = yield* parse("yard directory", () => parseTritownContext(directory));

      if (catalogMakes && JSON.stringify(catalogMakes) !== JSON.stringify(makes))
        return yield* invalid(
          "yard directory",
          "The native make directory changed between chunks.",
        );
      catalogMakes = makes;
      const pagesBefore = pages;
      const membership: string[] = [];
      const presence: string[] = [];

      do {
        const number = pages + 1;
        const operation = "catalog page " + number;
        const raw = yield* read(TRITOWN_ORIGIN + tritownPagePath(number, nonce), operation);
        const page = yield* parse(operation, () => parseTritownPage(raw, number));
        const hash = ordinarySha256(raw);

        if ((lastPage !== null && page.lastPage !== lastPage) || hashes.has(hash))
          return yield* invalid(
            operation,
            "Catalog pagination changed or repeated an earlier response.",
          );
        lastPage = page.lastPage;
        hashes.add(hash);

        for (const record of page.records) {
          if (seenUrls.has(record.donorUrl))
            return yield* invalid(operation, "The donor URL repeats within this census.");
          seenUrls.add(record.donorUrl);
          const result = transformTritownRecord(record, makes);
          const vin = result.status === "available" ? result.vehicle.vin : result.vin;

          if (vin && seenVins.has(vin))
            return yield* invalid(
              operation,
              "Multiple donor listings claim the same VIN or historic serial.",
            );

          if (vin) seenVins.add(vin);

          if (result.status === "available") {
            vehicles.push(result.vehicle);
            membership.push(JSON.stringify([result.vehicle.vin, result.vehicle.locationCode]));
          } else {
            rejected++;

            if (result.vin) {
              observedVins.push(result.vin);
              presence.push(result.vin);
            }
          }
        }

        pages = number;
      } while (pages < lastPage && pages - pagesBefore < chunkSize);

      checkpoints.push({
        pagesBefore,
        pagesAfter: pages,
        // The incumbent serializes Zod-validated cursor fields in schema order.
        afterSha256: ordinarySha256(
          JSON.stringify(
            pages === lastPage
              ? { phase: "complete" }
              : {
                  phase: "pages",
                  nextPage: pages + 1,
                  lastPage,
                  processed: vehicles.length + rejected,
                  emitted: vehicles.length,
                  rejected,
                  makes,
                  vins: [...seenVins],
                  urls: [...seenUrls],
                  hashes: [...hashes],
                },
          ),
        ),
        snapshotSha256: ordinarySha256(JSON.stringify([membership.sort(), presence.sort()])),
      });
    } while (pages < lastPage);

    if (Array.isArray(plan) && checkpoints.length !== plan.length)
      return yield* invalid(
        "source graph",
        "The accepted chunk plan contains chunks after the terminal page.",
      );
    const processed = vehicles.length + rejected;

    if (
      vehicles.length < TRITOWN_MINIMUM_INVENTORY ||
      (previous !== null && vehicles.length < Math.floor(previous * 0.5)) ||
      rejected > 0.1 * processed
    )
      return yield* invalid(
        "source acceptance",
        "The terminal TriTown census falls below its inventory floor, prior-run drift limit, or required-field quality threshold.",
      );

    return {
      yards: [TRITOWN_YARD],
      vehicles,
      observedVins,
      accounting: {
        recordsProcessed: processed,
        recordsRejected: rejected,
        recordsExcluded: 0,
        duplicateVehicles: 0,
      },
      evidence: { requests, bytes, pages, checkpoints },
    };
  });
}
