import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { streamNorthwestInventoryWithRequestGate } from "./northwest-connector";
import { NorthwestCursor } from "./northwest-cursor";
import { MODEL_CENSUS_DAY_MS } from "./model-census";
import {
  allVins,
  census,
  censusKey,
  coldStart,
  donors,
  every,
  gate,
  readDays,
  restoreFetch,
  summary,
  vin,
} from "./northwest-census-test-support";

afterEach(restoreFetch);

test("Northwest cold start reads every model and publishes its census", async () => {
  const { native, cold } = await coldStart();
  expect(cold.models).toEqual(Array.from({ length: 12 }, (_, i) => i));
  // Root, makes, one menu, 12 models, closing root and makes.
  expect(cold.requests).toBe(17);
  expect(cold.vins).toEqual(allVins(native));
  expect(
    cold.warnings.some((warning) => warning.startsWith("Previous Northwest")),
  ).toBe(false);
  expect(cold.warnings.at(-1)).toBe(
    "Northwest Read 12 of 12 model pages (cold 12); carried 0.",
  );

  // An unreadable previous checkpoint is a warned cold census, not a failure.
  const junk = await census(native, 601, { source: "northwest", junk: true });
  expect(junk.models).toHaveLength(12);
  expect(junk.warnings[0]).toBe(
    "Previous Northwest checkpoint is not a readable terminal census; reading every model page.",
  );
  // A census written under another contract is a warned cold census too.
  const parsed = NorthwestCursor.parse(JSON.stringify(cold.terminal));
  if (parsed.phase !== "complete" || !parsed.census)
    throw new Error("Expected a terminal census");
  const foreign = await census(native, 601, {
    ...parsed,
    census: { ...parsed.census, contract: "another contract" },
  });
  expect(foreign.models).toHaveLength(12);
  expect(foreign.warnings[0]).toContain("another parser or traversal contract");
  // A pre-incremental terminal cursor is a silent cold start.
  const legacy = await census(native, 601, {
    source: "northwest",
    version: 1,
    phase: "complete",
  });
  expect(legacy.models).toHaveLength(12);
  expect(legacy.warnings[0]).toStartWith("Northwest ");
  expect(legacy.warnings.at(-1)).toBe(
    "Northwest Read 12 of 12 model pages (cold 12); carried 0.",
  );
}, 120_000);

test("Northwest reads every model on every incremental run and reads changes", async () => {
  const { native, cold } = await coldStart();
  const parsed = NorthwestCursor.parse(JSON.stringify(cold.terminal));
  if (parsed.phase !== "complete" || !parsed.census)
    throw new Error("Expected a terminal census");
  expect(parsed.census.models.map((m) => m.key)).toEqual(
    every.map((i) => censusKey(i)),
  );
  // Day 601: no model changed, yet every model page is read (reason daily)
  // and nothing is carried, at the cost of a full read.
  const next = await census(native, 601, cold.terminal);
  expect(next.models).toEqual(every);
  expect(next.requests).toBe(cold.requests);
  expect(next.requests).toBe(17);
  expect(next.vins).toEqual(allVins(native));
  expect(next.warnings.at(-1)).toBe(
    summary(
      12,
      every.map(() => "daily"),
    ),
  );
  expect(next.warnings.at(-1)).toEndWith("; carried 0.");
  expect(readDays(next.terminal)).toEqual(every.map(() => 601));

  // Day 602: a sold donor changes model 4's badge, and model 5 is relabelled
  // at the same path and count, so its old evidence no longer binds. Count
  // and new name why those pages are read; every other page is read daily.
  native.rows.set(4, donors(4, 199));
  native.labels.set(5, "M5 SPORT");
  const reasons602 = every.map((i) =>
    i === 4 ? "count" : i === 5 ? "new" : "daily",
  );
  const changed = await census(native, 602, next.terminal);
  expect(changed.models).toEqual(every);
  expect(changed.requests).toBe(17);
  expect(changed.vins).toEqual(allVins(native));
  expect(changed.vins).not.toContain(vin(4, 200));
  expect(changed.warnings.at(-1)).toBe(summary(12, reasons602));
  expect(readDays(changed.terminal)).toEqual(every.map(() => 602));

  // Day 603: a newly published model is read as new, beside every other
  // model read daily.
  native.rows.set(12, donors(12, 10));
  const added = await census(native, 603, changed.terminal);
  expect(added.models).toEqual([...every, 12]);
  expect(added.requests).toBe(18);
  expect(added.vins).toEqual(allVins(native));
  expect(added.warnings.at(-1)).toBe(
    summary(13, [...every.map(() => "daily"), "new"]),
  );
}, 120_000);

test("Northwest reads a model whose donors changed under an unchanged badge", async () => {
  const { native, cold } = await coldStart();
  expect(cold.vins).toContain(vin(7, 200));
  // One donor is crushed and another placed under model 7: its key and badge
  // (200) stay the same, so only reading the page shows the swap.
  native.rows.set(7, [...donors(7, 199), vin(7, 999)]);
  const swapped = await census(native, 601, cold.terminal);
  expect(swapped.models).toEqual(every);
  expect(swapped.warnings.at(-1)).toBe(
    summary(
      12,
      every.map(() => "daily"),
    ),
  );
  expect(swapped.vins).toEqual(allVins(native));
  expect(swapped.vins).toContain(vin(7, 999));
  expect(swapped.vins).not.toContain(vin(7, 200));
  // The new census holds today's page for model 7, not the crushed donor.
  const parsed = NorthwestCursor.parse(JSON.stringify(swapped.terminal));
  if (parsed.phase !== "complete" || !parsed.census)
    throw new Error("Expected a terminal census");
  const model7 = parsed.census.models[7];
  expect(model7?.count).toBe(200);
  expect(model7?.readDay).toBe(601);
  expect(model7?.page.records.flatMap((r) => r.vins)).toContain(vin(7, 999));
  expect(model7?.page.records.flatMap((r) => r.vins)).not.toContain(
    vin(7, 200),
  );
}, 120_000);

test("Northwest reads every model on every run, even across missed runs", async () => {
  const { native, cold } = await coldStart();
  let previous = cold.terminal;
  // Skip days 601 and 602, run 603 and 604, skip 605, then run 606 and 607.
  // The first run after any missed day reads every model as gap; every other
  // run reads every model as daily.
  const gapDays = new Set([603, 606]);
  for (const day of [603, 604, 606, 607]) {
    const run = await census(native, day, previous);
    expect(run.models).toEqual(every);
    expect(run.requests).toBe(17);
    expect(run.warnings.at(-1)).toBe(
      summary(
        12,
        every.map(() => (gapDays.has(day) ? "gap" : "daily")),
      ),
    );
    expect(readDays(run.terminal)).toEqual(every.map(() => day));
    expect(run.vins).toEqual(allVins(native));
    previous = run.terminal;
  }
}, 120_000);

test("Northwest checkpoints charge a GET for every model page on an incremental run", async () => {
  const { cold } = await coldStart();
  const parsed = NorthwestCursor.parse(JSON.stringify(cold.terminal));
  if (parsed.phase !== "complete" || !parsed.census)
    throw new Error("Expected a terminal census");
  // Stop after the menu: no model page is carried in before the first read.
  const first = await Effect.runPromise(
    streamNorthwestInventoryWithRequestGate(
      {
        previousCursor: cold.terminal,
        now: () => 601 * MODEL_CENSUS_DAY_MS,
        maxPages: 3,
        onBatch: () => Effect.void,
      },
      gate,
    ),
  );
  const cursor = first.cursor;
  if (cursor.phase !== "models") throw new Error("Expected the model phase");
  expect(cursor.pages).toHaveLength(0);
  expect(cursor.requests).toBe(3);
  // Filling model 0 from the last accepted census without a GET breaks
  // request accounting: every page must be read.
  const previousPage = parsed.census.models[0]?.page;
  if (!previousPage) throw new Error("Expected model 0 evidence");
  expect(() =>
    NorthwestCursor.checkpoint({ ...cursor, pages: [previousPage] }),
  ).toThrow("request accounting");
  // Claiming a GET that read no page breaks it too.
  expect(() => NorthwestCursor.checkpoint({ ...cursor, requests: 4 })).toThrow(
    "request accounting",
  );
  // A run day cannot be cleared once requests were made.
  expect(() =>
    NorthwestCursor.checkpoint({ ...cursor, day: null, previous: null }),
  ).toThrow("run day or previous model census");
}, 120_000);

test("Northwest starts a warned cold census when carried evidence no longer holds", async () => {
  const { native, cold } = await coldStart();
  const parsed = NorthwestCursor.parse(JSON.stringify(cold.terminal));
  if (parsed.phase !== "complete" || !parsed.census)
    throw new Error("Expected a terminal census");
  const [first, second, ...rest] = parsed.census.models;
  const record = first?.page.records[0];
  if (!first || !second || !record) throw new Error("Expected model evidence");
  const warning =
    "Previous Northwest census evidence no longer matches its fingerprint or model context; reading every model page.";
  // Records changed under an unchanged fingerprint (for example a new
  // defaulted record field) would fail every run that carries model 0.
  const stale = {
    ...first,
    page: {
      ...first.page,
      records: [
        { ...record, inquiries: ["x"] },
        ...first.page.records.slice(1),
      ],
    },
  };
  const fingerprint = await census(native, 601, {
    ...parsed,
    census: { ...parsed.census, models: [stale, second, ...rest] },
  });
  expect(fingerprint.models).toEqual(Array.from({ length: 12 }, (_, i) => i));
  expect(fingerprint.warnings[0]).toBe(warning);
  expect(fingerprint.vins).toEqual(allVins(native));
  // A self-consistent page filed under another model's key is rejected too.
  const swapped = await census(native, 601, {
    ...parsed,
    census: {
      ...parsed.census,
      models: [
        { ...first, page: second.page },
        { ...second, page: first.page },
        ...rest,
      ],
    },
  });
  expect(swapped.models).toHaveLength(12);
  expect(swapped.warnings[0]).toBe(warning);
  expect(swapped.vins).toEqual(allVins(native));
}, 120_000);
