import { Effect, Schema } from "effect";
import { parseAlsautoOwner, parseAlsautoPage, type AlsautoPage } from "./documents.ts";
import { alsautoSnapshot } from "./snapshot.ts";
import { ALSAUTO_CATALOG, alsautoPageUrl } from "./yard.ts";

export class AlsautoRejected extends Schema.TaggedError<AlsautoRejected>()("AlsautoRejected", {
  message: Schema.String,
}) {}

const checked = <A>(parse: () => A) =>
  Effect.try({
    try: parse,
    catch: (error) =>
      new AlsautoRejected({
        message: error instanceof Error ? error.message : "Invalid Franklin inventory evidence",
      }),
  });

/** The owner page is cached. The first AJAX response controls the live extent.
 * Read the same pages again to prove that the complete ordered census stayed stable. */
export const readAlsautoCensus = Effect.fnUntraced(function* <E, R>(
  read: (url: string) => Effect.Effect<string, E, R>,
  previousAcceptedCount: number | null,
  startedAt: Date,
  directoryAuthority: "ajax" | "owner" = "ajax",
) {
  const opening = yield* read(ALSAUTO_CATALOG);
  const owner = yield* checked(() => parseAlsautoOwner(opening));
  const pages: AlsautoPage[] = [];
  let next: number | null = 1;

  while (next !== null) {
    const number: number = next;
    const raw = yield* read(alsautoPageUrl(number));
    const page: AlsautoPage = yield* checked(() => parseAlsautoPage(raw, number));
    const first = pages[0];
    const directory = directoryAuthority === "owner" ? owner : (first ?? page).makes;

    if (
      (first && first.total !== page.total) ||
      JSON.stringify(directory) !== JSON.stringify(page.makes)
    )
      return yield* new AlsautoRejected({
        message: "Franklin total or make directory changed during pagination",
      });
    pages.push(page);
    next = page.next;
  }

  const records = pages.flatMap((page) => page.records);

  if (
    records.length !== pages[0]?.total ||
    new Set(records.map((record) => record.lot)).size !== records.length
  )
    return yield* new AlsautoRejected({
      message: "Franklin census has a count mismatch or repeated lot",
    });

  for (const page of pages) {
    const raw = yield* read(alsautoPageUrl(page.page));
    const closing = yield* checked(() => parseAlsautoPage(raw, page.page));

    if (JSON.stringify(page) !== JSON.stringify(closing))
      return yield* new AlsautoRejected({
        message: "Franklin closing pagination, order or records changed",
      });
  }

  const closing = yield* read(ALSAUTO_CATALOG);
  const closingOwner = yield* checked(() => parseAlsautoOwner(closing));

  if (JSON.stringify(owner) !== JSON.stringify(closingOwner))
    return yield* new AlsautoRejected({ message: "Franklin closing owner directory changed" });
  const result = alsautoSnapshot(records, previousAcceptedCount, startedAt);

  if (result.errors.length)
    return yield* new AlsautoRejected({ message: result.errors.join(". ") });

  return {
    vehicles: result.vehicles,
    observedVins: result.observedVins,
    rejected: result.rejected,
    accounting: result.accounting,
  };
});
