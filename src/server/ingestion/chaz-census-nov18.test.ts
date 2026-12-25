import { afterEach, expect, test } from "bun:test";
import { MODEL_CENSUS_SWEEP_DAYS, ModelCensus } from "./model-census";
import {
  D,
  census,
  failing,
  healthyNov18Yard,
  ids,
  restoreFetch,
} from "./chaz-census-test-support";

afterEach(restoreFetch);

test("Chaz fails a Nov 18 run whose lightest slice lists one card per model while the menus keep their counts", async () => {
  // On the real Nov 18 graph, badges match healthy pages except the dead `&`
  // routes (9 of 1,116 badge cards). Slice 5 (ModelCensus.slice, a stable
  // sixth of the models) is the lightest: cut to one card per page it still
  // covers 93.4% of today's badges, above the 92% floor, and every cut page
  // re-reads identically at closing. Badge coverage alone would publish it
  // and confirm those pages as short. Against the cards last accepted for
  // those unchanged badges it lists 94.1%, below the replay floor, so nothing
  // is published.
  const { native, cold, daily, last } = await healthyNov18Yard(D + 4);
  expect(native.models).toHaveLength(240);
  const badges = native.models.reduce((n, m) => n + m.model.count, 0);
  const listed = native.models.reduce((n, m) => n + m.records.length, 0);
  expect([badges, listed]).toEqual([1116, 1107]);
  // Only slice 5 cut to one card per page passes the badge floor.
  const oneCard = (slice: number) =>
    native.models.reduce(
      (n, m) =>
        n +
        (ModelCensus.slice(m.key) === slice
          ? Math.min(m.records.length, 1)
          : m.records.length),
      0,
    );
  expect(
    ids(MODEL_CENSUS_SWEEP_DAYS).map(
      (slice) => oneCard(slice) >= Math.ceil(badges * 0.92),
    ),
  ).toEqual([false, false, false, false, false, true]);
  expect(oneCard(5)).toBe(1042);

  // A healthy cold run passes both floors: 99.2% of badges.
  // Opening 278 GETs, then contact, makes and both dead `&` routes.
  expect(cold.requests).toBe(282);
  expect(cold.vins).toHaveLength(1107);

  // Healthy daily runs to D + 4, each a full read. D + 1 reads the two dead
  // `&` routes as short (the cold run confirmed nothing) and re-reads them at
  // closing; from D + 2 every page is read as daily, and the confirmed dead
  // routes repeat their evidence, so closing skips them.
  expect(daily).toHaveLength(4);
  for (const [i, run] of daily.entries()) {
    const d = D + 1 + i;
    expect(run.requests).toBe(d === D + 1 ? 282 : 280);
    expect(run.warnings.at(-1)).toBe(
      d === D + 1
        ? "Chaz Read 240 of 240 model pages (daily 238, short 2); carried 0."
        : "Chaz Read 240 of 240 model pages (daily 240); carried 0.",
    );
    expect(run.vins).toEqual(cold.vins);
  }
  const previous = last.terminal;
  const day = D + 5;
  const sliced = native.models.filter((m) => ModelCensus.slice(m.key) === 5);
  expect(sliced).toHaveLength(30);
  expect(sliced.reduce((n, m) => n + m.model.count, 0)).toBe(102);
  for (const model of sliced) native.cut.add(model.key);
  expect(
    await failing(
      day,
      previous,
      "Chaz model pages list 1042 of 1107 cards that the last accepted census listed, less any drop in their counts, below the 97% coverage floor.",
    ),
  ).toBe(0);
  // Once the pages recover, a retry from the same accepted census publishes.
  native.cut.clear();
  const retry = await census(native, day, previous);
  expect(retry.vins).toEqual(cold.vins);
  expect(retry.requests).toBe(280);
  expect(retry.warnings.at(-1)).toBe(
    "Chaz Read 240 of 240 model pages (daily 240); carried 0.",
  );
}, 300_000);

test("Chaz keeps rejecting a slice cut to one card per model on every retry within six days", async () => {
  // Eleven healthy daily runs, then slice 5 is cut to one card per page on
  // D + 11: the replay floor must reject it, and nothing broken may be stored
  // as accepted evidence.
  const { native, daily, last } = await healthyNov18Yard(D + 10);
  expect(daily).toHaveLength(10);
  for (const [i, run] of daily.entries()) {
    // The dead `&` routes are re-read at closing only on D + 1, when they are
    // read as short and confirmed.
    expect(run.requests).toBe(i === 0 ? 282 : 280);
    expect(run.vins).toHaveLength(1107);
  }
  const previous = last.terminal;
  const day = D + 11;
  for (const model of native.models)
    if (ModelCensus.slice(model.key) === 5) native.cut.add(model.key);
  expect(
    await failing(
      day,
      previous,
      "Chaz model pages list 1042 of 1107 cards that the last accepted census listed, less any drop in their counts, below the 97% coverage floor.",
    ),
  ).toBe(0);
  // Rejected runs accept nothing, so the previous census stays at D + 10.
  // Every retry with a gap of 2 to 5 days from the last accepted run (a full
  // gap read) must still be rejected: one card per page covers 93.5% of
  // badges, above the 92% badge floor, so only the replay floor stops it.
  for (let retryDay = D + 12; retryDay <= D + 15; retryDay++)
    expect(
      await failing(retryDay, previous, "below the 97% coverage floor."),
    ).toBe(0);
  // Once the pages recover, a retry from the same accepted census publishes
  // every donor, reading every page.
  native.cut.clear();
  const retry = await census(native, day, previous);
  expect(retry.vins).toHaveLength(1107);
  expect(retry.requests).toBe(280);
  expect(retry.warnings.at(-1)).toBe(
    "Chaz Read 240 of 240 model pages (daily 240); carried 0.",
  );
}, 300_000);

test("Chaz judges a run like a full read once the last accepted run is six days old", async () => {
  // A real drop that stays rejected: after six days without an accepted run
  // every page is read again and the run is judged on the 92% badge floor,
  // so the yard is never stuck. One card per page on slice 5 covers 93.5% of
  // badges and publishes as the new truth.
  const { native, last } = await healthyNov18Yard(D + 10);
  for (const model of native.models)
    if (ModelCensus.slice(model.key) === 5) native.cut.add(model.key);
  const recovered = await census(native, D + 16, last.terminal);
  expect(recovered.warnings.at(-1)).toBe(
    "Chaz Read 240 of 240 model pages (gap 240); carried 0.",
  );
  expect(recovered.vins).toHaveLength(1042);
}, 300_000);
