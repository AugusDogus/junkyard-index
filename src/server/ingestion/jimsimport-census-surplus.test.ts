import { expect, test } from "bun:test";
import {
  AFTER_FULL,
  ALL,
  BADGES,
  CARDS,
  MISMATCHED,
  SHORT,
  SURPLUS,
  census,
  coldStart,
  confirmed,
  evidenceOf,
  expectFullRead,
  unconfirmedSurplus,
} from "./jimsimport-census-test-support";

test("Jim's Import re-reads a surplus page that lost donors down to its badge", async () => {
  // Some model pages list more cards than their badge. One that loses real
  // donors down to exactly its badge passes the cards-versus-badge closing
  // comparison, so closing re-reads it against its sticky surplus. The lower
  // page is not taken as the new truth: it stays short and is read as short
  // and re-read at closing every run until a normal incremental run reads it
  // six days after the drop.
  const { native, cold } = await coldStart();
  const published = new Set(cold.vins);
  const lost = (i: number) =>
    native
      .page(i)
      .records.slice(0, (CARDS[i] ?? 0) - (BADGES[i] ?? 0))
      .flatMap((r) => (r.vin && published.has(r.vin) ? [r.vin] : []));
  const model = SURPLUS.find((i) => (BADGES[i] ?? 0) > 0 && lost(i).length > 0);
  if (model === undefined)
    throw new Error("Fixture needs a surplus page with donors");
  const gone = lost(model);
  const day = 601;
  const badge = BADGES[model] ?? 0;
  const before = native.page(model);
  const surplus = before.records.length;
  native.setPage(
    model,
    { ...before, records: before.records.slice(before.records.length - badge) },
    badge,
  );
  // The cold run left the short page and every surplus page (this one too)
  // unconfirmed, so this first incremental run reads them as short and its
  // closing confirms all but this one, whose read fell below its surplus.
  expect(confirmed(cold.terminal)).toEqual([]);
  expect(unconfirmedSurplus(cold.terminal)).toEqual(SURPLUS);
  const dropped = await census(native, day, cold.terminal);
  // The page now matches its badge but fell below its sticky surplus, so
  // closing still re-reads it.
  expectFullRead(dropped, AFTER_FULL, MISMATCHED);
  expect(dropped.rereads).toContain(model);
  expect(dropped.rereads).toEqual(expect.arrayContaining(SHORT));
  expect(confirmed(dropped.terminal)).toEqual(SHORT);
  // A lower read never confirms the surplus it keeps.
  expect(unconfirmedSurplus(dropped.terminal)).toEqual([model]);
  expect(dropped.vins).toEqual(native.vins());
  for (const vin of gone) expect(dropped.vins).not.toContain(vin);
  const evidence = (terminal: unknown) => {
    const m = evidenceOf(terminal)[model];
    return {
      readDay: m?.readDay,
      expected: m?.expected,
      lowSince: m?.lowSince,
      ceiling: m?.ceiling,
      surplusConfirmed: m?.surplusConfirmed,
      confirmed: m?.confirmed,
    };
  };
  // One re-read at the badge does not erase the surplus.
  expect(evidence(dropped.terminal)).toEqual({
    readDay: day,
    expected: surplus,
    lowSince: day,
    ceiling: null,
    surplusConfirmed: false,
    confirmed: false,
  });

  // Daily normal incremental runs read every page. This one reads as short
  // and is re-read at closing until the sixth day after the drop lowers its
  // surplus to the badge. From then on it is a daily read. The lowered
  // surplus stays as a ceiling for twelve run days, but the page repeats the
  // evidence the lowering run's closing confirmed, so closing skips it. The
  // other mismatched pages, confirmed on day 601, repeat too.
  let previous = dropped.terminal;
  for (let today = day + 1; today <= day + 7; today++) {
    const reasons = ALL.map((i) =>
      i === model && today <= day + 6 ? "short" : "daily",
    );
    const run = await census(native, today, previous);
    expectFullRead(run, reasons, today <= day + 6 ? [model] : []);
    expect(run.vins).toEqual(native.vins());
    for (const vin of gone) expect(run.vins).not.toContain(vin);
    expect(confirmed(run.terminal)).toEqual(SHORT);
    // The kept surplus stays unconfirmed until the run that lowers it.
    expect(unconfirmedSurplus(run.terminal)).toEqual(
      today < day + 6 ? [model] : [],
    );
    expect(evidence(run.terminal)).toEqual(
      today < day + 6
        ? {
            readDay: today,
            expected: surplus,
            lowSince: day,
            ceiling: null,
            surplusConfirmed: false,
            confirmed: false,
          }
        : // lowSince + 6: the normal incremental run lowers the surplus, and
          // with none left the badge-sized page is its own expectation. The
          // old surplus stays as a ceiling.
          {
            readDay: today,
            expected: badge,
            lowSince: null,
            ceiling: surplus - badge,
            surplusConfirmed: true,
            confirmed: false,
          },
    );
    previous = run.terminal;
  }
}, 600_000);
