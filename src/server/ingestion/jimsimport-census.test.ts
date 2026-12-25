import { expect, test } from "bun:test";
import { JimsimportCursor } from "./jimsimport-cursor";
import type { JimsimportPage } from "./jimsimport-parser";
import { MODEL_CENSUS_DAY_MS, ModelCensus } from "./model-census";
import {
  AFTER_FULL,
  ALL,
  BADGES,
  DAILY,
  KEYS,
  MISMATCHED,
  MODELS,
  SHORT,
  SURPLUS,
  acceptedStart,
  census,
  coldStart,
  confirmed,
  evidenceOf,
  expectFullRead,
  sixth,
  unconfirmedSurplus,
  yard,
} from "./jimsimport-census-test-support";

test("Jim's Import cold start reads every model and publishes its census", async () => {
  const { native, cold } = await coldStart();
  expect(cold.models).toEqual(Array.from({ length: MODELS }, (_, i) => i));
  // Owner, makes, 33 menus, 334 models, closing makes, every read model
  // whose cards differ from its badge, and owner.
  expect(MISMATCHED).toHaveLength(23);
  expect(cold.rereads).toEqual(MISMATCHED);
  expect(cold.requests).toBe(2 + 33 + MODELS + 2 + MISMATCHED.length);
  expect(cold.vins).toEqual(native.vins());
  expect(cold.vins).toHaveLength(3649);
  expect(cold.warnings.some((w) => w.includes("every model page"))).toBe(false);
  expect(cold.warnings.at(-1)).toBe(
    `Jim's Import Read ${MODELS} of ${MODELS} model pages (cold ${MODELS}); carried 0.`,
  );
}, 120_000);

test("Jim's Import reads every model page on every incremental run and reads count changes", async () => {
  const { native, cold, next } = await acceptedStart();
  // A cold run confirms no short page and no surplus.
  expect(SHORT).toHaveLength(1);
  expect(SURPLUS).toHaveLength(22);
  expect([...SHORT, ...SURPLUS].sort((a, b) => a - b)).toEqual(MISMATCHED);
  expect(confirmed(cold.terminal)).toEqual([]);
  expect(unconfirmedSurplus(cold.terminal)).toEqual(SURPLUS);
  // Day 601, a normal incremental run: every model page is read. The short
  // page and the surplus pages the cold run left unconfirmed read as short,
  // every other page as a daily read, and closing re-reads each page whose
  // cards differ from its badge.
  expectFullRead(next, AFTER_FULL, MISMATCHED);
  expect(next.rereads).toEqual(expect.arrayContaining(SHORT));
  // This normal incremental run confirms them.
  expect(confirmed(next.terminal)).toEqual(SHORT);
  expect(unconfirmedSurplus(next.terminal)).toEqual([]);
  expect(evidenceOf(next.terminal).every((m) => m.readDay === 601)).toBe(true);
  expect(next.vins).toEqual(native.vins());

  // Day 602: a donor sells on a model whose cards match its badge; its badge
  // count changes, so that page reads as a count change and drops the donor.
  // Every other page is still read daily.
  const published = new Set(native.vins());
  const changed = ALL.find(
    (i) =>
      !MISMATCHED.includes(i) &&
      native.page(i).records.length >= 2 &&
      published.has(native.page(i).records[0]?.vin ?? ""),
  );
  if (changed === undefined) throw new Error("Fixture needs a sold donor");
  const before = native.page(changed);
  const sold = before.records[0];
  if (!sold?.vin) throw new Error("Fixture donor needs a VIN");
  native.setPage(
    changed,
    { ...before, records: before.records.slice(1) },
    before.records.length - 1,
  );
  // The mismatched pages repeat their confirmed evidence, so closing skips
  // them.
  const third = await census(native, 602, next.terminal);
  expectFullRead(
    third,
    ALL.map((i) => (i === changed ? "count" : "daily")),
    [],
  );
  expect(third.vins).toEqual(native.vins());
  expect(third.vins).not.toContain(sold.vin);
  expect(confirmed(third.terminal)).toEqual(SHORT);
  expect(evidenceOf(third.terminal).every((m) => m.readDay === 602)).toBe(true);
}, 240_000);

test("Jim's Import reads a model whose donor was crushed and replaced under an unchanged badge", async () => {
  const { native, next: accepted } = await acceptedStart();
  // Day 602: on a model whose cards match its badge, one donor leaves and
  // another arrives. The menu badge, the model key and the card count stay
  // the same, so nothing in the menus marks the page as changed.
  const published = new Set(accepted.vins);
  const model = ALL.find(
    (i) =>
      !MISMATCHED.includes(i) &&
      !sixth(602 % 6).includes(i) &&
      published.has(native.page(i).records[0]?.vin ?? ""),
  );
  if (model === undefined) throw new Error("Fixture needs a swappable donor");
  const before = native.page(model);
  const gone = before.records[0];
  if (!gone?.vin || !gone.image) throw new Error("Fixture donor needs a VIN");
  const stock = "ZZ" + gone.stock;
  const arrived = {
    ...gone,
    id: stock,
    stock,
    vin: "1FTZZ99Z9ZZ000001",
    destinations: gone.destinations.map((d) => d.replace(gone.stock, stock)),
    image: gone.image.replaceAll(gone.stock, stock),
  };
  expect(published.has(arrived.vin)).toBe(false);
  native.setPage(
    model,
    { ...before, records: [arrived, ...before.records.slice(1)] },
    before.records.length,
  );
  const terminal = JimsimportCursor.parse(accepted.terminal);
  if (terminal.phase !== "complete" || !terminal.census)
    throw new Error("Expected a terminal census");
  // Badge-only reuse would have carried the old page, outside today's sweep
  // slice, for up to six days.
  const controls = KEYS.map((key, i) => ({ key, count: BADGES[i] ?? 0 }));
  const cards = (page: JimsimportPage) => page.records.length;
  expect(
    ModelCensus.plan(controls, terminal.census, 602, {
      cards,
      reuse: "unchanged-key",
    })[model]?.kind,
  ).toBe("carry");
  // Daily reads read it, publish the arrival and drop the crushed donor.
  // The swapped page matches its badge, so closing does not re-read it, and
  // every confirmed mismatched page repeats its evidence.
  const swapped = await census(native, 602, accepted.terminal);
  expectFullRead(swapped, DAILY, []);
  expect(swapped.vins).toEqual(native.vins());
  expect(swapped.vins).toContain(arrived.vin);
  expect(swapped.vins).not.toContain(gone.vin);
  expect(evidenceOf(swapped.terminal)[model]?.page.records[0]?.vin).toBe(
    arrived.vin,
  );
}, 240_000);

test("Jim's Import treats an unreadable or incompatible previous cursor as a warned cold census", async () => {
  const native = yard();
  const fallback = await census(native, 600, {
    source: "jimsimport",
    junk: true,
  });
  expect(fallback.models).toHaveLength(MODELS);
  expect(fallback.warnings[0]).toContain("not a readable terminal census");
  expect(fallback.vins).toEqual(native.vins());

  const terminal = JimsimportCursor.parse(fallback.terminal);
  if (terminal.phase !== "complete" || !terminal.census)
    throw new Error("Expected a terminal census");
  const { checksum, ...state } = terminal;
  void checksum;
  const begin = (previousCursor: unknown) =>
    JimsimportCursor.begin(
      JimsimportCursor.initial(),
      601 * MODEL_CENSUS_DAY_MS,
      previousCursor,
    );
  // Another census contract is never reused.
  const foreign = begin(
    JimsimportCursor.checkpoint({
      ...state,
      census: { ...terminal.census, contract: "0".repeat(64) },
    }),
  );
  expect(foreign.warning).toContain("another parser or traversal contract");
  if (foreign.cursor.phase !== "owner") throw new Error("Wrong phase");
  expect(foreign.cursor.previous).toBeNull();
  // A pre-incremental terminal cursor stays readable and starts cold silently.
  const legacy = begin(
    JimsimportCursor.checkpoint({
      source: "jimsimport",
      version: 1,
      scope: "f".repeat(64),
      requests: 738,
      bytes: 50 * 1024 * 1024,
      phase: "complete",
    }),
  );
  expect(legacy.warning).toBeNull();
  if (legacy.cursor.phase !== "owner") throw new Error("Wrong phase");
  expect(legacy.cursor.previous).toBeNull();
  expect(legacy.cursor.day).toBe(601);
  // The compatible census is adopted.
  const adopted = begin(fallback.terminal);
  expect(adopted.warning).toBeNull();
  if (adopted.cursor.phase !== "owner") throw new Error("Wrong phase");
  expect(adopted.cursor.previous?.models).toHaveLength(MODELS);
}, 120_000);
