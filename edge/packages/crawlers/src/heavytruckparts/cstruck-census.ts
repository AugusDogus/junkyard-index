import { Effect } from "effect";
import { checkTruckCensus, InvalidTruckCensus } from "./failure.ts";
import { parseCstruckPage, parseCstruckStore, type CstruckPage } from "./cstruck-pages.ts";
import { cstruckSnapshot } from "./cstruck-snapshot.ts";
import {
  CSTRUCK_MAX_REQUESTS,
  CSTRUCK_RANGES,
  CSTRUCK_STORE,
  CSTRUCK_YARD,
  cstruckRangeUrl,
  type CstruckQuery,
} from "./cstruck-yard.ts";
import { heavyTruckPartsHash } from "./html.ts";

function cstruckRoster(pages: readonly CstruckPage[], total: number) {
  // Since 2026-11-19 the native year sort no longer breaks ties by item ID, so
  // offset pages can repeat one same-year item and skip another. Uncapped
  // ranges are single complete pages, and the unfiltered census adds years the
  // range controls cannot express. Both must agree per item and per year.
  const unfiltered = pages.filter((p) => "page" in p.range).flatMap((p) => p.records);
  const ranged = pages.filter((p) => !("page" in p.range) && !p.capped).flatMap((p) => p.records);
  const rows = new Map<string, CstruckPage["records"][number]>();
  const years = [new Map<string, number>(), new Map<string, number>()];

  for (const [index, group] of [unfiltered, ranged].entries())
    for (const r of group) {
      const prior = rows.get(r.id);

      if (
        prior &&
        heavyTruckPartsHash(JSON.stringify(prior)) !== heavyTruckPartsHash(JSON.stringify(r))
      )
        throw new Error("C&S year ranges disagree with the unfiltered native census");
      rows.set(r.id, r);

      const year = Number(r.year),
        counts = years[index];

      if (/^\d{4}$/.test(r.year) && year >= 1970 && year <= 2027 && counts)
        counts.set(r.year, (counts.get(r.year) ?? 0) + 1);
    }

  if (
    heavyTruckPartsHash(JSON.stringify([...(years[0] ?? [])].sort())) !==
    heavyTruckPartsHash(JSON.stringify([...(years[1] ?? [])].sort()))
  )
    throw new Error("C&S year ranges disagree with the unfiltered native census");
  const records = [...rows.values()];

  if (unfiltered.length !== total || records.length !== total)
    throw new Error("C&S complete enumeration does not reconcile to the independent store count");

  return records;
}

export function readCstruckCensus(
  read: (url: string) => Effect.Effect<string, InvalidTruckCensus>,
) {
  return Effect.gen(function* () {
    const opening = yield* read(CSTRUCK_STORE);
    const total = yield* checkTruckCensus(() => parseCstruckStore(opening));
    const pending: CstruckQuery[] = [...CSTRUCK_RANGES, { page: 1 }];
    const pages: CstruckPage[] = [];
    let query = pending.shift();

    while (query !== undefined) {
      if (2 + (pages.length + 1) * 2 > CSTRUCK_MAX_REQUESTS)
        return yield* new InvalidTruckCensus({
          message: "C&S census exceeds the incumbent request bound.",
        });

      const target = query;
      const url = yield* checkTruckCensus(() => cstruckRangeUrl(target));
      const raw = yield* read(url);
      const page = yield* checkTruckCensus(() => parseCstruckPage(raw, target));
      pages.push(page);

      if ("page" in target) {
        if (page.hasMore) pending.unshift({ page: target.page + 1 });
      } else if (page.capped) {
        const [first, last] = target;

        if (first === last)
          return yield* new InvalidTruckCensus({
            message: "C&S single year reaches the native card limit.",
          });
        const middle = Math.floor((first + last) / 2);
        pending.unshift([first, middle], [middle + 1, last]);
      }

      query = pending.shift();
    }

    const result = yield* checkTruckCensus(() => cstruckSnapshot(cstruckRoster(pages, total)));

    for (const page of pages) {
      const raw = yield* read(cstruckRangeUrl(page.range));

      yield* checkTruckCensus(() => {
        if (
          heavyTruckPartsHash(JSON.stringify(parseCstruckPage(raw, page.range))) !==
          heavyTruckPartsHash(JSON.stringify(page))
        )
          throw new Error("C&S closing page changed identity, membership, metadata or pagination");
      });
    }

    const closing = yield* read(CSTRUCK_STORE);

    yield* checkTruckCensus(() => {
      if (parseCstruckStore(closing) !== total)
        throw new Error("C&S independent store count changed during census");
    });

    return {
      ...result,
      yards: [CSTRUCK_YARD],
      presence: result.observedVins.map((vin) => ({ vin, locationCode: CSTRUCK_YARD.code })),
    };
  });
}
