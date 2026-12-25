import { expect } from "bun:test";
import { Effect } from "effect";
import { JimsimportProviderError } from "./jimsimport-client";
import { streamJimsimportInventory } from "./jimsimport-connector";
import { JimsimportCursor } from "./jimsimport-cursor";
import type { JimsimportMenu, JimsimportPage } from "./jimsimport-parser";
import {
  jimsimportFixture,
  jimsimportOpeningFixture,
  nativeModelMenu,
  nativeModelPage,
} from "./jimsimport-test-fixtures";
import { jimsimportModels, jimsimportSnapshot } from "./jimsimport-transform";
import {
  JIMSIMPORT_CATALOG,
  JIMSIMPORT_ORIGIN,
  JIMSIMPORT_OWNER,
} from "./jimsimport-yard-metadata";
import { MODEL_CENSUS_DAY_MS, ModelCensus } from "./model-census";
import { sharedRun } from "./shared-run-test-support";

export const fixture = jimsimportOpeningFixture();
export const MODELS = fixture.pages.length;

/** Rendered HTML per page object, shared by every yard: pages are replaced,
 * never edited. */
const rendered = new WeakMap<JimsimportPage, string>();
function pageHtml(page: JimsimportPage) {
  const html = rendered.get(page) ?? nativeModelPage(page);
  rendered.set(page, html);
  return html;
}

/** The saved Nov 15 native graph (33 makes, 334 models), editable between
 * runs. Each model page and make menu is served as rendered native HTML.
 * `urls` is the request log of the runs this yard already served. */
export function yard(urls: string[] = []) {
  const menus: JimsimportMenu[] = fixture.menus.map((menu) => ({
    make: menu.make,
    models: menu.models.map((model) => ({ ...model })),
  }));
  const pages = new Map(fixture.pages.map((page) => [page.modelPath, page]));
  // Model paths whose page renders the native empty result while the menus
  // still count their donors.
  const broken = new Set<string>();
  // Model paths whose page renders only its first card while the menus still
  // count every donor.
  const cut = new Set<string>();
  const body = (url: string) => {
    if (url === JIMSIMPORT_OWNER) return jimsimportFixture("owner").body;
    if (url === JIMSIMPORT_CATALOG) return jimsimportFixture("catalog").body;
    const menu = menus.find((m) => JIMSIMPORT_ORIGIN + m.make.path === url);
    if (menu) return nativeModelMenu(menu);
    const path = url.slice(JIMSIMPORT_ORIGIN.length);
    const page = pages.get(path);
    if (!page) return undefined;
    if (!page.records.length || broken.has(path))
      return jimsimportFixture("empty").body;
    if (cut.has(path))
      return nativeModelPage({ ...page, records: page.records.slice(0, 1) });
    return pageHtml(page);
  };
  return {
    urls,
    broken,
    cut,
    readPage: (url: string) => {
      urls.push(url);
      const value = body(url);
      return value === undefined
        ? Effect.fail(new JimsimportProviderError("test route", url))
        : Effect.succeed(value);
    },
    /** Replaces a model page and publishes its new badge count. */
    setPage(index: number, page: JimsimportPage, count: number) {
      const model = jimsimportModels(menus)[index]?.model;
      if (!model) throw new Error("Missing fixture model " + index);
      model.count = count;
      pages.set(page.modelPath, page);
    },
    page: (index: number) => {
      const page = pages.get(fixture.pages[index]?.modelPath ?? "");
      if (!page) throw new Error("Missing fixture page " + index);
      return page;
    },
    vins: () =>
      jimsimportSnapshot(
        menus,
        fixture.pages.map((p) => pages.get(p.modelPath) ?? p),
      )
        .vehicles.map((v) => v.vin)
        .sort(),
  };
}

/** One full run on `day`, seeded by the previous terminal cursor. */
export async function census(
  native: ReturnType<typeof yard>,
  day: number,
  previousCursor: unknown,
) {
  const before = native.urls.length;
  let cursor: unknown = undefined;
  let phase = "";
  const vins: string[] = [];
  const warnings: string[] = [];
  while (phase !== "complete") {
    const result = await Effect.runPromise(
      streamJimsimportInventory({
        previousUniqueInventory: null,
        startCursor: cursor,
        // Only the first chunk may adopt a census; later chunks must not.
        previousCursor,
        now: () => day * MODEL_CENSUS_DAY_MS + 7 * 60 * 60 * 1000,
        readPage: native.readPage,
        onBatch: (batch) =>
          Effect.sync(() => {
            vins.push(...batch.map((v) => v.vin));
          }),
      }),
    );
    warnings.push(...result.warnings);
    phase = result.cursor.phase;
    cursor = JSON.parse(JSON.stringify(result.cursor));
  }
  const paths = fixture.pages.map((p) => JIMSIMPORT_ORIGIN + p.modelPath);
  const urls = native.urls.slice(before);
  const indexes = urls.flatMap((url) => {
    const index = paths.indexOf(url);
    return index < 0 ? [] : [index];
  });
  return {
    terminal: cursor,
    requests: urls.length,
    // Opening reads; a repeat of a model already read is its closing re-read.
    models: indexes.filter((index, i) => indexes.indexOf(index) === i),
    rereads: indexes.filter((index, i) => indexes.indexOf(index) !== i),
    vins: vins.sort(),
    warnings,
  };
}

const coldRun = sharedRun(async () => {
  const native = yard();
  return { cold: await census(native, 600, null), urls: native.urls };
});
const acceptedRun = sharedRun(async () => {
  const { native, cold } = await coldStart();
  const next = await census(native, 601, cold.terminal);
  return { cold, next, urls: native.urls };
});

/** An unmodified yard after its cold run on day 600. The run is made once per
 * test file; the yard and the run are the caller's own. */
export async function coldStart() {
  const { cold, urls } = await coldRun();
  return { native: yard(urls), cold };
}

/** The same yard after an unchanged day 601, the first incremental run. */
export async function acceptedStart() {
  const { cold, next, urls } = await acceptedRun();
  return { native: yard(urls), cold, next };
}

/** Census key per fixture model, built exactly as the connector builds it
 * (parent make path and label, model path and label). */
export const KEYS = jimsimportModels(fixture.menus).map(
  ({ make, model }, index) => {
    if (model.path !== fixture.pages[index]?.modelPath)
      throw new Error("Fixture pages must follow published model order");
    return JSON.stringify([make.path, make.label, model.path, model.label]);
  },
);

/** Published badge and saved cards per fixture model. */
export const BADGES = jimsimportModels(fixture.menus).map(
  ({ model }) => model.count,
);
export const CARDS = fixture.pages.map((page) => page.records.length);

/** Fixture models whose saved cards differ from their published badge. */
export const MISMATCHED = jimsimportModels(fixture.menus).flatMap(
  ({ model }, i) =>
    fixture.pages[i]?.records.length === model.count ? [] : [i],
);

/** Fixture models listing fewer cards than their badge (the explicit-empty
 * SUBARU_PASS. at badge 1). */
export const SHORT = CARDS.flatMap((cards, i) =>
  cards < (BADGES[i] ?? 0) ? [i] : [],
);

/** Fixture models listing more cards than their badge (placeholder or surplus
 * rows). A cold or gap read leaves their surplus unconfirmed, so the next
 * normal incremental run reads them again (reason "short"). */
export const SURPLUS = CARDS.flatMap((cards, i) =>
  cards > (BADGES[i] ?? 0) ? [i] : [],
);

/** Census evidence per model stored by a terminal cursor. */
export function evidenceOf(terminal: unknown) {
  const accepted = JimsimportCursor.parse(terminal);
  if (accepted.phase !== "complete" || !accepted.census)
    throw new Error("Expected a terminal census");
  return accepted.census.models;
}

/** Models a terminal cursor's census stores as confirmed short. */
export const confirmed = (terminal: unknown) =>
  evidenceOf(terminal).flatMap((m, i) => (m.confirmed ? [i] : []));

/** Models a terminal cursor's census stores with an unconfirmed surplus. */
export const unconfirmedSurplus = (terminal: unknown) =>
  evidenceOf(terminal).flatMap((m, i) => (m.surplusConfirmed ? [] : [i]));

export const ALL = Array.from({ length: MODELS }, (_, i) => i);

/** One sixth of the models (`part` 0 to 5), by their stable key hash. Every
 * page is read every run; this only picks a spread-out set of pages for a
 * site fault, as one broken sweep slice used to be. */
export const sixth = (part: number) =>
  KEYS.flatMap((key, i) => (ModelCensus.slice(key) === part ? [i] : []));

/** Read reasons of the first normal incremental run after a cold or gap
 * run: the short page and every surplus page it left unconfirmed are read as
 * short, every other page as a daily read. */
export const AFTER_FULL = ALL.map((i) =>
  MISMATCHED.includes(i) ? "short" : "daily",
);
/** Read reasons once every short page and surplus is confirmed. */
export const DAILY = ALL.map(() => "daily");

/** The run warning for one read reason per model, in published order. */
function summary(reasons: readonly string[]) {
  const counts = new Map<string, number>();
  for (const reason of reasons)
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const listed = [...counts].map(([reason, n]) => `${reason} ${n}`);
  return `Jim's Import Read ${reasons.length} of ${MODELS} model pages (${listed.join(", ")}); carried 0.`;
}

/** A run that read every model page once with these reasons and re-read
 * `rereads` at closing, with request accounting of a full read: owner, make
 * directory, 33 menus, every model, closing make directory, re-reads, owner. */
export function expectFullRead(
  run: Awaited<ReturnType<typeof census>>,
  reasons: readonly string[],
  rereads: readonly number[],
) {
  expect(run.models).toEqual(ALL);
  expect(run.rereads).toEqual([...rereads]);
  expect(run.requests).toBe(2 + 33 + MODELS + 2 + rereads.length);
  expect(run.warnings.at(-1)).toBe(summary(reasons));
}

/** Runs one chunked crawl that must fail before publishing anything, and
 * returns the native URLs it requested. */
export async function rejected(
  native: ReturnType<typeof yard>,
  day: number,
  last: Awaited<ReturnType<typeof census>>,
  message: string,
) {
  const before = native.urls.length;
  let published = 0;
  let cursor: unknown = undefined;
  await expect(
    (async () => {
      for (;;) {
        const result = await Effect.runPromise(
          streamJimsimportInventory({
            previousUniqueInventory: last.vins.length,
            startCursor: cursor,
            previousCursor: last.terminal,
            now: () => day * MODEL_CENSUS_DAY_MS,
            readPage: native.readPage,
            onBatch: (batch) =>
              Effect.sync(() => {
                published += batch.length;
              }),
            onYards: () =>
              Effect.sync(() => {
                published++;
              }),
          }),
        );
        if (result.cursor.phase === "complete") return;
        cursor = JSON.parse(JSON.stringify(result.cursor));
      }
    })(),
  ).rejects.toThrow(message);
  expect(published).toBe(0);
  return native.urls.slice(before);
}

/** Model page URLs in published order. */
export const PATHS = fixture.pages.map((p) => JIMSIMPORT_ORIGIN + p.modelPath);
