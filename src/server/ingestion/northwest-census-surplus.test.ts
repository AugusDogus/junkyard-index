import { afterEach, expect, test } from "bun:test";
import { NorthwestCursor } from "./northwest-cursor";
import {
  allVins,
  census,
  censusKey,
  donors,
  every,
  restoreFetch,
  summary,
  yard,
} from "./northwest-census-test-support";

afterEach(restoreFetch);

test("Northwest re-reads a surplus page that lost cards down to exactly its badge", async () => {
  const native = yard();
  // Model 3's healthy page lists ten surplus rows beyond its badge.
  native.badges.set(3, 190);
  const cold = await census(native, 600, null);
  const model3 = (terminal: unknown) => {
    const parsed = NorthwestCursor.parse(JSON.stringify(terminal));
    if (parsed.phase !== "complete" || !parsed.census)
      throw new Error("Expected a terminal census");
    return parsed.census.models[3];
  };
  // The cold read first saw the surplus, so it is stored unconfirmed.
  expect(model3(cold.terminal)).toEqual({
    key: censusKey(3),
    count: 190,
    readDay: 600,
    expected: 200,
    lowSince: null,
    lowCount: null,
    lowRise: null,
    ceiling: null,
    ceilingSince: null,
    recheck: false,
    surplusConfirmed: false,
    confirmed: false,
    page: expect.anything(),
  });
  // The first incremental run reads model 3 as short (its surplus is
  // unconfirmed), every other model as daily, and closing re-reads model 3
  // (200 cards against a 190 badge); that run confirms the surplus.
  const confirming = await census(native, 601, cold.terminal);
  expect(confirming.models).toEqual([...every, 3]);
  expect(confirming.vins).toEqual(allVins(native));
  expect(confirming.warnings.at(-1)).toBe(
    summary(
      12,
      every.map((i) => (i === 3 ? "short" : "daily")),
    ),
  );
  expect(model3(confirming.terminal)).toEqual({
    key: censusKey(3),
    count: 190,
    readDay: 601,
    expected: 200,
    lowSince: null,
    lowCount: null,
    lowRise: null,
    ceiling: null,
    ceilingSince: null,
    recheck: false,
    surplusConfirmed: true,
    confirmed: false,
    page: expect.anything(),
  });
  // Real donors leave model 3 until its page lists exactly its badge. Its
  // confirmed surplus makes it a daily read, not a short one.
  const day = 602;
  native.rows.set(3, donors(3, 190));
  const cut = await census(native, day, confirming.terminal);
  // Cards equal the badge but fall below the 200 the last census listed, so
  // closing re-reads the page.
  expect(cut.models).toEqual([...every, 3]);
  expect(cut.vins).toEqual(allVins(native));
  expect(cut.warnings.at(-1)).toBe(
    summary(
      12,
      every.map(() => "daily"),
    ),
  );
  // The surplus is sticky: the drop keeps the 200 expectation (still
  // confirmed) and opens a low window on the cut day instead of accepting 190
  // as the new truth.
  expect(model3(cut.terminal)).toEqual({
    key: censusKey(3),
    count: 190,
    readDay: day,
    expected: 200,
    lowSince: day,
    lowCount: 190,
    lowRise: 0,
    ceiling: null,
    ceilingSince: null,
    recheck: false,
    surplusConfirmed: true,
    confirmed: false,
    page: expect.anything(),
  });
  // While it lists fewer than 200, every following daily run reads it as
  // short and closing re-reads it. One lagging re-read cannot lower the
  // surplus; only a normal incremental run six run days after the low window
  // opened lowers it to what the page lists.
  let terminal = cut.terminal;
  for (let daily = day + 1; daily <= day + 6; daily++) {
    const run = await census(native, daily, terminal);
    expect(run.models).toEqual([...every, 3]);
    expect(run.vins).toEqual(allVins(native));
    expect(run.warnings.at(-1)).toBe(
      summary(
        12,
        every.map((i) => (i === 3 ? "short" : "daily")),
      ),
    );
    const lowered = daily - day >= 6;
    expect(model3(run.terminal)).toEqual({
      key: censusKey(3),
      count: 190,
      readDay: daily,
      expected: lowered ? 190 : 200,
      lowSince: lowered ? null : day,
      lowCount: lowered ? null : 190,
      lowRise: lowered ? null : 0,
      ceiling: lowered ? 10 : null,
      ceilingSince: lowered ? daily : null,
      recheck: false,
      surplusConfirmed: true,
      confirmed: false,
      page: expect.anything(),
    });
    terminal = run.terminal;
  }
  // Once lowered, the page is no longer short and is read as daily. It still
  // lists fewer than its count plus the ceiling, but repeats the evidence the
  // lowering run's closing confirmed, so closing does not re-read it.
  const after = await census(native, day + 7, terminal);
  expect(after.models).toEqual(every);
  expect(after.vins).toEqual(allVins(native));
  expect(after.warnings.at(-1)).toBe(
    summary(
      12,
      every.map(() => "daily"),
    ),
  );
  expect(model3(after.terminal)).toEqual({
    key: censusKey(3),
    count: 190,
    readDay: day + 7,
    expected: 190,
    lowSince: null,
    lowCount: null,
    lowRise: null,
    // Lowered by time while the page still lists less: the old surplus stays
    // as a ceiling for closing re-reads.
    ceiling: 10,
    ceilingSince: day + 6,
    recheck: false,
    surplusConfirmed: true,
    confirmed: false,
    page: expect.anything(),
  });
}, 120_000);
