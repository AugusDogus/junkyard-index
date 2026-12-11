import { Clock, Context, Effect, Schema } from "effect";
import { acceptCensus, RejectedCensus } from "./census.ts";
import { readCollection, type Page } from "./catalog.ts";
import { readDonor, type Donor } from "./donor.ts";
import { ALSHNED_CONTACT, ALSHNED_CATALOG, ALSHNED_MAX_BYTES, parseOwner } from "./native.ts";

const Run = Schema.Struct({
  id: Schema.NonEmptyString,
  startedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  previousAcceptedCount: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export class ReceiptUnavailable extends Schema.TaggedError<ReceiptUnavailable>()(
  "ReceiptUnavailable",
  {
    ordinal: Schema.Int,
    url: Schema.String,
    message: Schema.String,
  },
) {}

export class BristolDocuments extends Context.Service<
  BristolDocuments,
  {
    read: (
      runId: string,
      ordinal: number,
      url: string,
    ) => Effect.Effect<string, ReceiptUnavailable>;
  }
>()("@junkyard-index/BristolDocuments") {}

// Cloudflare checkpoints the compact parsed record. On replay its bytes and ordinal
// still count towards the census, even when the body reader never runs again.
export const BristolStep = Context.Reference<
  <A, E>(ordinal: number, url: string, parse: Effect.Effect<A, E>) => Effect.Effect<A, E>
>("@junkyard-index/BristolStep", { defaultValue: () => (_ordinal, _url, parse) => parse });

function membership({ bytes: _bytes, ...page }: Page) {
  return JSON.stringify(page);
}

export function runBristolCensus(input: typeof Run.Type) {
  return Effect.gen(function* () {
    const run = yield* Schema.decodeUnknownEffect(Run)(input);
    const reader = yield* BristolDocuments;
    const checkpoint = yield* BristolStep;
    let ordinal = 0;
    let bytes = 0;

    const withinDeadline = Effect.gen(function* () {
      const age = (yield* Clock.currentTimeMillis) - run.startedAt;

      if (age < 0 || age > 2 * 60 * 60 * 1000)
        return yield* new RejectedCensus({
          message: "Bristol run is outside its two-hour evidence window. Start a fresh run.",
        });
    });

    const read = <A, E>(url: string, parse: (raw: string) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        yield* withinDeadline;

        if (bytes > 512 * 1024 * 1024 - ALSHNED_MAX_BYTES)
          return yield* new RejectedCensus({
            message:
              "Bristol run exhausted its document budget. Retain the last accepted inventory.",
          });
        const index = ordinal++;

        const record = yield* checkpoint(
          index,
          url,
          Effect.gen(function* () {
            const raw = yield* reader.read(run.id, index, url);

            return { bytes: Buffer.byteLength(raw), value: yield* parse(raw) };
          }),
        );

        yield* withinDeadline;
        bytes += record.bytes;

        return record.value;
      });

    yield* read(ALSHNED_CONTACT, parseOwner);
    const pages: Page[] = [];
    const handles = new Set<string>();
    let url: string | null = ALSHNED_CATALOG;

    while (url !== null) {
      const openingUrl: string = url;
      const page: Page = yield* read(openingUrl, (raw) => readCollection(raw, openingUrl));

      if (
        page.page !== pages.length + 1 ||
        page.total !== (pages[0]?.total ?? page.total) ||
        page.cards.some((card) => handles.has(card.handle))
      ) {
        return yield* new RejectedCensus({
          message:
            "Bristol opening inventory changed total, repeated a donor or skipped a page. Restart with a fresh census.",
        });
      }

      for (const card of page.cards) handles.add(card.handle);
      pages.push(page);
      url = page.next;
    }

    const donors: Donor[] = [];

    for (const page of pages)
      for (const card of page.cards)
        donors.push(yield* read(card.url, (raw) => readDonor(raw, card)));
    const census = yield* acceptCensus(donors, run.previousAcceptedCount);

    for (const opening of pages) {
      const closing = yield* read(opening.url, (raw) => readCollection(raw, opening.url));

      if (membership(opening) !== membership(closing))
        return yield* new RejectedCensus({
          message:
            "Bristol closing membership or pagination changed. Retain the last accepted inventory and restart.",
        });
    }

    yield* withinDeadline;

    return census;
  });
}
