import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { streamNorthwestInventoryWithRequestGate } from "./northwest-connector";
import { NorthwestCursor } from "./northwest-cursor";
import { NORTHWEST_ORIGIN } from "./northwest-yard-metadata";
import { MODEL_CENSUS_DAY_MS } from "./model-census";
import {
  MAKE,
  allVins,
  census,
  coldStart,
  donors,
  every,
  gate,
  guardedRun,
  modelReads,
  originalFetch,
  restoreFetch,
  shortStart,
  summary,
  yard,
} from "./northwest-census-test-support";

afterEach(restoreFetch);

test("Northwest confirms a model read with fewer cards than its badge at closing", async () => {
  // Model 3's badge promises one more donor than its page lists.
  const { native, cold, confirming } = await shortStart();
  // Model 3 is read once in the model phase and once more at closing.
  expect(cold.models).toEqual([...Array.from({ length: 12 }, (_, i) => i), 3]);
  expect(cold.requests).toBe(18);
  expect(cold.vins).toEqual(allVins(native));
  // A cold run confirms nothing, closing re-read or not.
  const coldCensus = NorthwestCursor.parse(JSON.stringify(cold.terminal));
  if (coldCensus.phase !== "complete" || !coldCensus.census)
    throw new Error("Expected a terminal census");
  expect(coldCensus.census.models.map((m) => m.confirmed)).toEqual(
    Array.from({ length: 12 }, () => false),
  );

  // The next incremental run reads every model, model 3 as short, re-reads
  // model 3 at closing and confirms it.
  expect(confirming.models).toEqual([...every, 3]);
  // Root, makes, one menu, 12 models, closing root, makes and model 3.
  expect(confirming.requests).toBe(18);
  expect(confirming.vins).toEqual(allVins(native));
  expect(confirming.warnings.at(-1)).toBe(
    summary(
      12,
      every.map((i) => (i === 3 ? "short" : "daily")),
    ),
  );
  const confirmed = NorthwestCursor.parse(JSON.stringify(confirming.terminal));
  if (confirmed.phase !== "complete" || !confirmed.census)
    throw new Error("Expected a terminal census");
  expect(confirmed.census.models.map((m) => m.confirmed)).toEqual(
    Array.from({ length: 12 }, (_, i) => i === 3),
  );

  // A confirmed short page is still read the next day (reason daily). It
  // repeats its confirmed evidence, so closing skips its re-read and it stays
  // confirmed.
  const again = await census(native, 602, confirming.terminal);
  expect(again.models).toEqual(every);
  expect(again.requests).toBe(17);
  expect(again.vins).toEqual(allVins(native));
  expect(again.warnings.at(-1)).toBe(
    summary(
      12,
      every.map(() => "daily"),
    ),
  );
  const reconfirmed = NorthwestCursor.parse(JSON.stringify(again.terminal));
  if (reconfirmed.phase !== "complete" || !reconfirmed.census)
    throw new Error("Expected a terminal census");
  expect(reconfirmed.census.models.map((m) => m.confirmed)).toEqual(
    Array.from({ length: 12 }, (_, i) => i === 3),
  );

  // A short page that does not repeat at closing is never accepted.
  const modelUrl = NORTHWEST_ORIGIN + MAKE + "/M3/";
  const nativeFetch = globalThis.fetch;
  let modelReads = 0;
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      if (input === modelUrl && modelReads++ === 1)
        native.rows.set(3, donors(3, 199));
      return nativeFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  let cursor: NorthwestCursor = NorthwestCursor.initial;
  let callbacks = 0;
  const run = async () => {
    for (;;) {
      const result = await Effect.runPromise(
        streamNorthwestInventoryWithRequestGate(
          {
            startCursor: cursor,
            previousCursor: null,
            now: () => 600 * MODEL_CENSUS_DAY_MS,
            maxPages: 8,
            onBatch: () => Effect.sync(() => void callbacks++),
            onYards: () => Effect.sync(() => void callbacks++),
          },
          gate,
        ),
      );
      if (result.status === "complete") return result;
      cursor = result.cursor;
    }
  };
  await expect(run()).rejects.toThrow("Closing Northwest model list M3");
  expect(modelReads).toBe(2);
  expect(callbacks).toBe(0);
  // The failed run keeps its last validated checkpoint at the closing re-read.
  expect(cursor.phase).toBe("closing");
}, 120_000);

test("Northwest marks only closing-confirmed short pages and re-reads unconfirmed ones", async () => {
  const { native, cold, confirming: first } = await shortStart();
  const parsed = NorthwestCursor.parse(JSON.stringify(cold.terminal));
  if (parsed.phase !== "complete" || !parsed.census)
    throw new Error("Expected a terminal census");
  // Closing re-read model 3, but a cold run confirms no short page.
  expect(parsed.census.models.map((m) => m.confirmed)).toEqual(
    Array.from({ length: 12 }, () => false),
  );
  // The next incremental run reads the unconfirmed page as short and confirms
  // it at closing; full pages are not short and are read as daily.
  expect(first.models).toEqual([...every, 3]);
  expect(first.vins).toEqual(allVins(native));
  expect(first.warnings.at(-1)).toBe(
    summary(
      12,
      every.map((i) => (i === 3 ? "short" : "daily")),
    ),
  );
  const confirmed = NorthwestCursor.parse(JSON.stringify(first.terminal));
  if (confirmed.phase !== "complete" || !confirmed.census)
    throw new Error("Expected a terminal census");
  expect(confirmed.census.models.map((m) => m.confirmed)).toEqual(
    Array.from({ length: 12 }, (_, i) => i === 3),
  );
  // Evidence that lost its confirmation is read as short (not merely daily)
  // and confirmed again at closing.
  const unconfirmed = await census(native, 602, {
    ...confirmed,
    census: {
      ...confirmed.census,
      models: confirmed.census.models.map((m) => ({ ...m, confirmed: false })),
    },
  });
  expect(unconfirmed.models).toEqual([...every, 3]);
  expect(unconfirmed.vins).toEqual(allVins(native));
  expect(unconfirmed.warnings.at(-1)).toBe(
    summary(
      12,
      every.map((i) => (i === 3 ? "short" : "daily")),
    ),
  );
}, 120_000);

test("Northwest fails a run whose model cards fall short of today's model badges", async () => {
  // A site fault renders empty model pages for a sixth of the models while the
  // menus look normal. Every page is read, so only the floor stops the run.
  const { native, cold } = await coldStart();
  for (const model of [2, 7]) native.broken.add(model);
  const published = { callbacks: 0 };
  const shortfall =
    "list 2000 of 2400 cards promised by today's model counts, below the 95% coverage floor";
  const before = native.urls.length;
  await expect(guardedRun(601, cold.terminal, published)).rejects.toThrow(
    shortfall,
  );
  // Every model was read and both empty pages were re-read at closing.
  expect(modelReads(native, before)).toEqual([...every, 2, 7]);
  // The rejection holds on the next day's gap read and after an outage (the
  // last accepted run six days old), since the badge floor always applies.
  await expect(guardedRun(602, cold.terminal, published)).rejects.toThrow(
    shortfall,
  );
  await expect(guardedRun(606, cold.terminal, published)).rejects.toThrow(
    shortfall,
  );
  expect(published.callbacks).toBe(0);
}, 120_000);

test("Northwest fails an incremental run whose pages are cut to one card each", async () => {
  // Accurate badges already fail such a cut on the 95% badge floor and the 1%
  // unrecovered rule. Pages that list more cards than their badge (surplus
  // rows) hide it from both, so only the replay of last accepted cards sees it.
  const native = yard();
  const cut = [2, 7];
  for (const model of every) {
    native.rows.set(model, donors(model, 400));
    if (cut.includes(model)) native.badges.set(model, 2);
  }
  const cold = await census(native, 600, null);
  expect(cold.vins).toEqual(allVins(native));
  // A sixth of the pages list one card each while every menu keeps its counts.
  for (const model of cut) native.rows.set(model, donors(model, 1));
  const published = { callbacks: 0 };
  const replay =
    "list 4002 of 4800 cards that the last accepted census listed, less any drop in their counts, below the 97% coverage floor";
  const before = native.urls.length;
  await expect(guardedRun(601, cold.terminal, published)).rejects.toThrow(
    replay,
  );
  // Every model was read; the cut pages differ from their badges, so closing
  // re-read them too.
  expect(modelReads(native, before)).toEqual([...every, 2, 7]);
  // After the rejection, gap reads stay judged against the same census while
  // it is under six days old.
  await expect(guardedRun(602, cold.terminal, published)).rejects.toThrow(
    replay,
  );
  await expect(guardedRun(605, cold.terminal, published)).rejects.toThrow(
    replay,
  );
  expect(published.callbacks).toBe(0);
  // Six days on (an outage, or a real drop rejected that long) the run is
  // judged like a cold run, on the badge floor, so the yard is not blocked.
  const outage = await guardedRun(606, cold.terminal, published);
  expect(outage.status).toBe("complete");
  expect(published.callbacks).toBe(2);
  expect(outage.warnings.at(-1)).toBe(
    summary(
      12,
      every.map(() => "gap"),
    ),
  );
}, 120_000);
