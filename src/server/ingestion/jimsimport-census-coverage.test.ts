import { expect, test } from "bun:test";
import {
  JIMSIMPORT_MINIMUM_BADGE_COVERAGE,
  JimsimportCursor,
} from "./jimsimport-cursor";
import { MODEL_CENSUS_REPLAY_MINIMUM, ModelCensus } from "./model-census";
import {
  AFTER_FULL,
  ALL,
  BADGES,
  CARDS,
  DAILY,
  KEYS,
  MISMATCHED,
  MODELS,
  PATHS,
  SHORT,
  SURPLUS,
  acceptedStart,
  census,
  coldStart,
  confirmed,
  evidenceOf,
  expectFullRead,
  fixture,
  rejected,
  sixth,
  unconfirmedSurplus,
} from "./jimsimport-census-test-support";

/** Cards a run lists, each model capped at its badge, when the pages in
 * `faulty` list `fault(cards)` cards instead. */
const coveredWith = (
  faulty: readonly number[],
  fault: (cards: number) => number,
) =>
  CARDS.reduce(
    (sum, cards, i) =>
      sum + Math.min(faulty.includes(i) ? fault(cards) : cards, BADGES[i] ?? 0),
    0,
  );

/** The sixth of the models that leaves the most cards under `fault`: the
 * hardest one to catch. */
const hardestSixth = (fault: (cards: number) => number) => {
  const part = [0, 1, 2, 3, 4, 5].reduce((best, p) =>
    coveredWith(sixth(p), fault) > coveredWith(sixth(best), fault) ? p : best,
  );
  expect(sixth(part).length).toBeGreaterThan(0);
  return sixth(part);
};

test("Jim's Import fails a run whose read cards fall short of today's badges", async () => {
  // A site fault renders a sixth of the model pages empty while the menus
  // keep their counts. Every page is read and closing would confirm the
  // empty pages, so badge coverage must reject the run before closing.
  const { native, cold } = await coldStart();
  const broken = hardestSixth(() => 0);
  for (const i of broken) {
    const path = fixture.pages[i]?.modelPath;
    if (path) native.broken.add(path);
  }
  const urls = await rejected(
    native,
    601,
    cold,
    `below the ${JIMSIMPORT_MINIMUM_BADGE_COVERAGE * 100}% coverage floor`,
  );
  // The opening read every model page (owner, make directory, 33 menus and
  // every model) and the run stops at its end: no closing re-reads.
  expect(urls).toHaveLength(2 + 33 + MODELS);
  expect(urls.filter((url) => PATHS.includes(url))).toEqual(PATHS);
  expect(urls.at(-1)).toBe(PATHS.at(-1));
}, 120_000);

test("Jim's Import fails an incremental run whose sixth of model pages lists one card each", async () => {
  // A site fault renders only the first card of each model page in a sixth of
  // the models while the menus keep their counts. Every page is read and
  // closing would confirm the short pages, so only coverage catches it.
  const { native, next: last } = await acceptedStart();
  // The sixth that leaves the most cards: the hardest one to catch.
  const cut = hardestSixth((cards) => Math.min(cards, 1));
  // A healthy daily run came first, so the faulty day reads incrementally
  // against a census that confirmed every short page and surplus.
  const day = 602;
  for (const i of cut) {
    const path = fixture.pages[i]?.modelPath;
    if (path) native.cut.add(path);
  }
  const urls = await rejected(
    native,
    day,
    last,
    `promised by today's model counts, below the ${JIMSIMPORT_MINIMUM_BADGE_COVERAGE * 100}% coverage floor`,
  );
  // The opening read every model page and the run stops at its end: no
  // closing re-reads.
  expect(urls).toHaveLength(2 + 33 + MODELS);
  expect(urls.filter((url) => PATHS.includes(url))).toEqual(PATHS);
  expect(urls.at(-1)).toBe(PATHS.at(-1));
  // Independently of badge accuracy, the replay floor alone rejects the same
  // pages against the last accepted census.
  const terminal = JimsimportCursor.parse(last.terminal);
  if (terminal.phase !== "complete" || !terminal.census)
    throw new Error("Expected a terminal census");
  expect(
    ModelCensus.coverage(
      "Jim's Import",
      {
        controls: KEYS.map((key, i) => ({ key, count: BADGES[i] ?? 0 })),
        pages: fixture.pages.map((page, i) =>
          cut.includes(i)
            ? { ...page, records: page.records.slice(0, 1) }
            : page,
        ),
        previous: terminal.census,
        day,
        cards: (page) => page.records.length,
      },
      0,
      (i) => fixture.pages[i]?.modelPath ?? "?",
    ),
  ).toContain(
    `below the ${Math.round(MODEL_CENSUS_REPLAY_MINIMUM * 1000) / 10}% coverage floor`,
  );
}, 240_000);

test("Jim's Import confirms short pages at closing, still reads them every run and skips their re-read while they repeat", async () => {
  const { native, cold, next: confirming } = await acceptedStart();
  // Badges are not card counts here: only pages with fewer cards than their
  // badge (the explicit-empty SUBARU_PASS. at badge 1) are short.
  expect(SHORT).toHaveLength(1);
  const model = SHORT[0] ?? -1;
  // A cold run never confirms a short page, even after its closing re-read.
  expect(cold.rereads).toContain(model);
  expect(confirmed(cold.terminal)).toEqual([]);
  // Nor any surplus page.
  expect(unconfirmedSurplus(cold.terminal)).toEqual(SURPLUS);
  // The next normal incremental run reads it again as short, with every
  // surplus page the cold run left unconfirmed; its closing re-reads them
  // identically, and those confirmations are stored.
  expectFullRead(confirming, AFTER_FULL, MISMATCHED);
  expect(confirming.rereads).toContain(model);
  expect(unconfirmedSurplus(confirming.terminal)).toEqual([]);
  const terminal = JimsimportCursor.parse(confirming.terminal);
  if (terminal.phase !== "complete" || !terminal.census)
    throw new Error("Expected a terminal census");
  expect(confirmed(confirming.terminal)).toEqual(SHORT);
  expect(terminal.census.models[model]?.readDay).toBe(601);
  const day = 602;
  // Confirmed short evidence is never carried: the page is read again as a
  // daily read. Its required donors repeat its confirmed evidence, so
  // closing skips it, and every confirmed surplus page likewise.
  const daily = await census(native, day, confirming.terminal);
  expectFullRead(daily, DAILY, []);
  expect(confirmed(daily.terminal)).toEqual(SHORT);
  expect(unconfirmedSurplus(daily.terminal)).toEqual([]);
  expect(evidenceOf(daily.terminal)[model]?.readDay).toBe(day);
  // The same evidence without its in-run confirmation reads as short.
  const { checksum, ...state } = terminal;
  void checksum;
  const unconfirmed = JimsimportCursor.checkpoint({
    ...state,
    census: {
      ...terminal.census,
      models: terminal.census.models.map((m, i) =>
        i === model ? { ...m, confirmed: false } : m,
      ),
    },
  });
  // Read as short, it is re-read at closing again; the confirmed surplus
  // pages, read daily and unchanged, are not.
  const reread = await census(native, day, unconfirmed);
  expectFullRead(
    reread,
    ALL.map((i) => (i === model ? "short" : "daily")),
    [model],
  );
  expect(reread.vins).toEqual(native.vins());
  expect(unconfirmedSurplus(reread.terminal)).toEqual([]);
  const next = JimsimportCursor.parse(reread.terminal);
  if (next.phase !== "complete" || !next.census)
    throw new Error("Expected a terminal census");
  expect(next.census.models[model]?.confirmed).toBe(true);
  expect(next.census.models[model]?.readDay).toBe(day);
}, 240_000);
