import { Context, Effect, Schema } from "effect";
import { parsePickapartvaPage, parsePickapartvaSearch, type PickapartvaPage } from "./parser.ts";
import { PickapartvaRecovery, PICKAPARTVA_MAX_REPLANS } from "./recovery.ts";
import { buildPickapartvaSnapshot, pickapartvaTies } from "./snapshot.ts";
import {
  PICKAPARTVA_CATALOG,
  PICKAPARTVA_DOCUMENT_BYTES,
  PICKAPARTVA_MAX_MAKES,
  PICKAPARTVA_MAX_PAGES,
  PICKAPARTVA_YARDS,
  pickapartvaSearchHref,
} from "./yard-metadata.ts";

const maxSearches = (PICKAPARTVA_MAX_PAGES - 1) * (2 * PICKAPARTVA_MAX_MAKES + 3);

export const PICKAPARTVA_DOCUMENTS =
  (PICKAPARTVA_MAX_REPLANS + 2) * (PICKAPARTVA_MAX_PAGES + maxSearches) + 3;

export class PickapartvaCensusError extends Schema.TaggedError<PickapartvaCensusError>()(
  "PickapartvaCensusError",
  { message: Schema.String },
) {}

export class PickapartvaDocuments extends Context.Service<
  PickapartvaDocuments,
  {
    read: (
      ordinal: number,
      url: string,
    ) => Effect.Effect<
      { body: string; sentAt: number; finishedAt: number },
      PickapartvaCensusError
    >;
  }
>()("@junkyard-index/PickapartvaDocuments") {}

const failure = (message: string) => new PickapartvaCensusError({ message });

function check<A>(operation: string, evaluate: () => A) {
  return Effect.try({
    try: evaluate,
    catch: (error) =>
      failure(
        operation + ": " + (error instanceof Error ? error.message : "invalid source evidence"),
      ),
  });
}

export function replayPickapartvaCensus(startedAt: number, endedAt: number) {
  return Effect.gen(function* () {
    const source = yield* PickapartvaDocuments;

    let finishedAt = startedAt,
      ordinal = 0,
      replans = 0;

    let recoveries: PickapartvaRecovery[] = [];

    const read = Effect.fnUntraced(function* (url: string) {
      if (ordinal >= PICKAPARTVA_DOCUMENTS)
        return yield* failure("Pick-A-Part VA replay exceeded its request limit.");

      const document = yield* source.read(ordinal++, url);
      const bytes = Buffer.byteLength(document.body);

      if (
        !Number.isSafeInteger(document.sentAt) ||
        !Number.isSafeInteger(document.finishedAt) ||
        document.sentAt < finishedAt ||
        document.finishedAt < document.sentAt ||
        document.finishedAt > endedAt ||
        bytes < 1 ||
        bytes > PICKAPARTVA_DOCUMENT_BYTES
      )
        return yield* failure("Pick-A-Part VA document has invalid size or capture timestamps.");

      finishedAt = document.finishedAt;

      return document.body;
    });

    const page = Effect.fnUntraced(function* (url: string, number: number) {
      const html = yield* read(url);

      return yield* check("Native catalog page " + number, () =>
        parsePickapartvaPage(html, number),
      );
    });

    for (let round = 0; round <= PICKAPARTVA_MAX_REPLANS + 1; round++) {
      const pages: { url: string; page: PickapartvaPage }[] = [];
      let nextUrl: string | null = PICKAPARTVA_CATALOG;

      while (nextUrl !== null) {
        const url: string = nextUrl;
        const record: PickapartvaPage = yield* page(url, pages.length + 1);
        pages.push({ url, page: record });
        nextUrl = record.nextUrl;
      }

      const ties = yield* check("Set Date ties", () => pickapartvaTies(pages));
      const planned = PickapartvaRecovery.reconcile(recoveries, ties, finishedAt);
      recoveries = planned.recoveries;

      if (recoveries.every(PickapartvaRecovery.resolved)) {
        const snapshot = yield* check("Complete global census", () =>
          buildPickapartvaSnapshot(pages, recoveries),
        );

        for (const number of new Set([1, Math.min(2, pages.length), pages.length])) {
          const opening = pages[number - 1];

          if (!opening)
            return yield* failure("Missing opening control for native catalog page " + number);
          const closing = yield* page(opening.url, number);

          if (closing.hash !== opening.page.hash)
            return yield* failure(
              "Pick-A-Part VA opening and closing catalog page " + number + " differ.",
            );
        }

        return { snapshot, documents: ordinal, yards: Object.values(PICKAPARTVA_YARDS) };
      }

      if (round > 0 && planned.replans.length > 0 && ++replans > PICKAPARTVA_MAX_REPLANS)
        return yield* failure(
          "Pick-A-Part VA exhausted its Set Date replans. Inspect the archive.",
        );

      for (const [index, initial] of recoveries.entries()) {
        let recovery = initial;

        while (
          recovery.pending[0] &&
          recoveries.every((value) => PickapartvaRecovery.fresh(value, finishedAt))
        ) {
          const { id, make } = recovery.pending[0];
          const url = pickapartvaSearchHref(recovery.date, id, make);

          if (!url) return yield* failure("Invalid Pick-A-Part VA Set Date search.");
          const html = yield* read(url);
          recovery = yield* check("Set Date search", () =>
            PickapartvaRecovery.record(
              recovery,
              url,
              parsePickapartvaSearch(html, recovery.date, id, make),
            ),
          );
        }

        recoveries[index] = recovery;
      }
    }

    return yield* failure("Pick-A-Part VA archive did not produce a closed census.");
  });
}
