import { Context, Effect, Schema } from "effect";
import { Catalog, readCatalogPage } from "./catalog.ts";
import { Profile, readSellerProfile } from "./profile.ts";
import { assessTruck, truckVin } from "./assessment.ts";
import { BIGTRUCKPAGE_YARD, bigtruckpageCatalogUrl } from "./yard.ts";

export class TruckReceiptUnavailable extends Schema.TaggedError<TruckReceiptUnavailable>()(
  "TruckReceiptUnavailable",
  { ordinal: Schema.Int, url: Schema.String, message: Schema.String },
) {}

export class BigTruckDocuments extends Context.Service<
  BigTruckDocuments,
  { read: (ordinal: number, url: string) => Effect.Effect<string, TruckReceiptUnavailable> }
>()("@junkyard-index/BigTruckDocuments") {}

class RejectedTruckCensus extends Schema.TaggedError<RejectedTruckCensus>()("RejectedTruckCensus", {
  message: Schema.String,
}) {}

const header = { source: Schema.Literal("bigtruckpage"), version: Schema.Literal(1) };
const pages = Schema.Array(Catalog).check(Schema.isMaxLength(500));

export const TruckCheckpoint = Schema.Union([
  Schema.Struct({ ...header, phase: Schema.Literal("profile") }),
  Schema.Struct({ ...header, phase: Schema.Literal("catalog"), profile: Profile, pages }),
  Schema.Struct({
    ...header,
    phase: Schema.Literal("verify"),
    profile: Profile,
    pages: pages.check(Schema.isMinLength(1)),
    nextPage: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  }),
]).check(
  Schema.makeFilter((cursor) => {
    if (cursor.phase === "profile") return true;
    const first = cursor.pages[0];

    if (!first) return cursor.phase === "catalog";

    const urls = new Set<string>(),
      vins = new Set<string>();

    let accepted = 0,
      total = 0;

    for (const [index, page] of cursor.pages.entries()) {
      if (page.page !== index + 1 || page.total !== first.total || page.lastPage !== first.lastPage)
        return false;

      for (const card of page.records) {
        const vin = truckVin(card);

        if (urls.has(card.url) || (vin !== null && vins.has(vin))) return false;
        urls.add(card.url);

        if (vin !== null) vins.add(vin);
        total++;

        if (assessTruck(card).status === "available") accepted++;
      }
    }

    if (cursor.phase === "catalog") return cursor.pages.length < first.lastPage;

    return (
      cursor.pages.length === first.lastPage &&
      total === first.total &&
      cursor.nextPage <= first.lastPage &&
      accepted > 0 &&
      (total - accepted) / total <= 0.1
    );
  }),
);

type TruckCheckpoint = typeof TruckCheckpoint.Type;

export const initialTruckCheckpoint: TruckCheckpoint = {
  source: "bigtruckpage",
  version: 1,
  phase: "profile",
};

const strict = { onExcessProperty: "error" } as const;

function finishCensus(pages: readonly (typeof Catalog.Type)[], previous: number | null) {
  const vehicles = [];
  const rejections = [];
  const observedVins: string[] = [];
  let row = 0;

  for (const page of pages) {
    for (const card of page.records) {
      row++;
      const result = assessTruck(card);

      if (result.status === "available") vehicles.push(result.vehicle);
      else {
        rejections.push({ row, url: card.url, vin: result.vin });

        if (result.vin) observedVins.push(result.vin);
      }
    }
  }

  if (vehicles.length < 16 || (previous !== null && vehicles.length < Math.floor(previous * 0.5)))
    return Effect.fail(
      new RejectedTruckCensus({
        message: `BigTruckPage accepted ${vehicles.length} vehicles against floor 16 and prior count ${previous ?? "unavailable"}. Retain the last accepted inventory.`,
      }),
    );

  return Effect.succeed({
    vehicles,
    rejections,
    observedVins: observedVins.sort(),
    yards: [BIGTRUCKPAGE_YARD],
    accounting: {
      recordsProcessed: row,
      recordsExcluded: 0,
      recordsRejected: rejections.length,
      duplicateVehicles: 0,
    },
  });
}

const options = Schema.Struct({
  cursor: TruckCheckpoint,
  maxUnits: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })),
  previousAcceptedCount: Schema.NullOr(Schema.Natural),
});

export function runTruckChunk(input: typeof options.Type) {
  return Effect.gen(function* () {
    const {
      cursor: initial,
      maxUnits,
      previousAcceptedCount,
    } = yield* Schema.decodeUnknownEffect(options)(input, strict);

    const reader = yield* BigTruckDocuments;

    const read = (ordinal: number, url: string) =>
      reader.read(ordinal, url).pipe(
        Effect.timeoutOrElse({
          duration: "25 seconds",
          orElse: () =>
            Effect.fail(
              new TruckReceiptUnavailable({
                ordinal,
                url,
                message:
                  "BigTruckPage response exceeded its 25-second deadline. Retain the previous checkpoint.",
              }),
            ),
        }),
      );

    let cursor = initial;

    for (let units = 0; units < maxUnits; units++) {
      if (cursor.phase === "profile") {
        const profile = yield* readSellerProfile(yield* read(0, BIGTRUCKPAGE_YARD.websiteUrl));

        cursor = { ...initialTruckCheckpoint, phase: "catalog", profile, pages: [] };
      } else if (cursor.phase === "catalog") {
        const number = cursor.pages.length + 1;

        const page = yield* readCatalogPage(
          yield* read(number, bigtruckpageCatalogUrl(number)),
          number,
        );

        const pages = [...cursor.pages, page];
        cursor = yield* Schema.decodeUnknownEffect(TruckCheckpoint)(
          number === page.lastPage
            ? { ...cursor, phase: "verify", nextPage: 1, pages }
            : { ...cursor, pages },
          strict,
        );
      } else {
        const page = cursor.nextPage,
          expected = cursor.pages[page - 1];

        const url = bigtruckpageCatalogUrl(page);

        const closing = yield* readCatalogPage(yield* read(cursor.pages.length + page, url), page);

        if (
          !expected ||
          expected.fingerprint !== closing.fingerprint ||
          JSON.stringify(expected.records) !== JSON.stringify(closing.records) ||
          expected.total !== closing.total ||
          expected.lastPage !== closing.lastPage
        )
          return yield* new RejectedTruckCensus({
            message: `BigTruckPage closing page ${page} differs from the opening census. Restart from the seller profile.`,
          });

        if (page === cursor.pages.length)
          return {
            status: "complete" as const,
            census: yield* finishCensus(cursor.pages, previousAcceptedCount),
          };
        cursor = { ...cursor, nextPage: page + 1 };
      }
    }

    return { status: "paused" as const, cursor };
  }).pipe(
    Effect.timeoutOrElse({
      duration: "2 minutes",
      orElse: () =>
        Effect.fail(
          new RejectedTruckCensus({
            message:
              "BigTruckPage exceeded the two-minute chunk deadline. Retain the previous verified checkpoint.",
          }),
        ),
    }),
  );
}
