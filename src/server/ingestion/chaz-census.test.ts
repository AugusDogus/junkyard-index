import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { streamChazInventoryWithRequestGate } from "./chaz-connector";
import { ChazCursor } from "./chaz-cursor";
import { chazHash } from "./chaz-parser";
import { CHAZ_ORIGIN } from "./chaz-yard-metadata";
import { MODEL_CENSUS_DAY_MS, MODEL_CENSUS_SWEEP_DAYS } from "./model-census";
import {
  D,
  allVins,
  census,
  date,
  donors,
  failing,
  gate,
  healthyYard,
  ids,
  key,
  label,
  reads,
  record,
  restoreFetch,
  summary,
  yard,
} from "./chaz-census-test-support";

afterEach(restoreFetch);

test("Chaz cold start reads every model and publishes its census", async () => {
  const { native, cold } = await healthyYard(D);
  expect(cold.models).toEqual(Array.from({ length: 12 }, (_, i) => i));
  // contact, arrivals, makes, one menu, 12 models, closing contact and makes.
  expect(cold.requests).toBe(18);
  expect(cold.vins).toEqual(allVins(native));
  // A missing previous cursor is a silent cold start.
  expect(cold.warnings).toHaveLength(2);
  expect(cold.warnings.at(-1)).toBe(
    "Chaz Read 12 of 12 model pages (cold 12); carried 0.",
  );
  // A pre-incremental terminal cursor is also a silent cold start.
  const legacy = await census(native, D + 1, {
    source: "chaz",
    version: 1,
    phase: "complete",
  });
  expect(legacy.models).toHaveLength(12);
  expect(legacy.warnings).toHaveLength(2);
  // An unreadable previous checkpoint is a warned cold census, not a failure.
  const junk = await census(native, D + 1, { source: "chaz", junk: true });
  expect(junk.models).toHaveLength(12);
  expect(junk.warnings[0]).toBe(
    "Previous Chaz checkpoint is not a readable terminal census; reading every model page.",
  );
  // A census from another contract or from a later day is never adopted.
  const terminal = cold.terminal;
  if (
    typeof terminal !== "object" ||
    terminal === null ||
    !("census" in terminal) ||
    typeof terminal.census !== "object"
  )
    throw new Error("Expected a terminal census");
  const foreign = await census(native, D + 1, {
    ...terminal,
    census: { ...terminal.census, contract: "another-contract" },
  });
  expect(foreign.models).toHaveLength(12);
  expect(foreign.warnings[0]).toContain("another parser or traversal contract");
  const future = await census(native, D - 1, terminal);
  expect(future.models).toHaveLength(12);
  expect(future.warnings[0]).toContain("dated after this run");
});

test("Chaz reads every model page on every run and labels the changes", async () => {
  const { native, cold, last: next } = await healthyYard(D + 1);
  const twelve = ids(12);
  const [sold, swappedModel, excludedModel, staleModel] = [1, 2, 3, 4];
  // Day D + 1: nothing changed, yet every model page is read again (daily),
  // at the cost of a full read: contact, arrivals, makes, one menu, 12
  // models, closing contact and makes.
  expect(next.models).toEqual(twelve);
  expect(next.requests).toBe(cold.requests);
  expect(next.requests).toBe(18);
  expect(next.warnings.at(-1)).toBe(
    "Chaz Read 12 of 12 model pages (daily 12); carried 0.",
  );
  expect(next.vins).toEqual(allVins(native));

  // Day D + 2: a sold donor changes one model's count; on another a donor is
  // swapped for a fresh arrival at the same count, which labels its read a
  // trigger. A fresh arrival on a third model never reaches its model page,
  // and an arrival entered weeks ago on a fourth is missing too: neither page
  // changes.
  native.rows.set(sold, donors(sold, 39));
  const swapped = record(swappedModel, 41, date(D + 1));
  // Model cards carry no Enter Date; only the arrival card does.
  native.rows.set(swappedModel, [
    ...donors(swappedModel).slice(1),
    record(swappedModel, 41),
  ]);
  const excluded = record(excludedModel, 41, date(D + 1));
  const stale = record(staleModel, 41, date(D - 14));
  native.setArrivals([swapped, excluded, stale]);
  const changed = await census(native, D + 2, next.terminal);
  const changedReads = reads(twelve, [
    [sold, "count"],
    [swappedModel, "trigger"],
    [excludedModel, "trigger"],
  ]);
  expect(changed.models).toEqual([...changedReads.keys()]);
  // The stale arrival triggers nothing, but its model is still read daily.
  expect(changedReads.get(staleModel)).toBe("daily");
  expect(changed.requests).toBe(18);
  // Arrival-only donors stay published through the arrival union.
  expect(changed.vins).toEqual(allVins(native));
  expect(changed.vins).toContain(excluded[0]);
  expect(changed.vins).toContain(stale[0]);
  expect(changed.warnings.at(-1)).toBe(summary(12, changedReads));

  // Day D + 3: the excluded arrival (entered the day before the previous run)
  // triggers once more; the swapped model's page now lists its arrival, so it
  // is read as daily rather than triggered.
  const again = await census(native, D + 3, changed.terminal);
  const againReads = reads(twelve, [[excludedModel, "trigger"]]);
  expect(again.models).toEqual([...againReads.keys()]);
  expect(againReads.get(swappedModel)).toBe("daily");
  expect(again.warnings.at(-1)).toBe(summary(12, againReads));

  // Day D + 4: the excluded arrival is now too old to trigger, and a newly
  // published model is read.
  native.rows.set(12, donors(12));
  const added = await census(native, D + 4, again.terminal);
  const addedReads = reads(ids(13), [[12, "new"]]);
  expect(added.models).toEqual([...addedReads.keys()]);
  expect(addedReads.get(excludedModel)).toBe("daily");
  expect(added.requests).toBe(19);
  expect(added.vins).toEqual(allVins(native));
  expect(added.warnings.at(-1)).toBe(summary(13, addedReads));
});

test("Chaz publishes a donor placed under an unchanged badge and drops the crushed one", async () => {
  // A donor crushed and another placed under the same model keeps the badge
  // and raises no arrival trigger. Only reading the page every day sees it.
  const { native, last } = await healthyYard(D + 1);
  const twelve = ids(12);
  const model = 5;
  const crushed = record(model, 1);
  const placed = record(model, 41);
  native.rows.set(model, [...donors(model).slice(1), placed]);
  // The badge still reads 40 and the arrivals page is unchanged.
  expect(native.rows.get(model)).toHaveLength(40);
  const swapped = await census(native, D + 2, last.terminal);
  expect(swapped.models).toEqual(twelve);
  expect(swapped.requests).toBe(18);
  expect(swapped.warnings.at(-1)).toBe(
    "Chaz Read 12 of 12 model pages (daily 12); carried 0.",
  );
  expect(swapped.vins).toContain(placed[0]);
  expect(swapped.vins).not.toContain(crushed[0]);
  expect(swapped.vins).toEqual(allVins(native));
  // The next run keeps the new donor and still reads the page.
  const after = await census(native, D + 3, swapped.terminal);
  expect(after.models).toEqual(twelve);
  expect(after.vins).toContain(placed[0]);
  expect(after.vins).not.toContain(crushed[0]);
});

test("Chaz reads every model page on every run, even across missed runs", async () => {
  const { native, cold } = await healthyYard(D);
  const twelve = ids(12);
  let previous = cold.terminal;
  // Skip days D + 1 and D + 2 entirely: the run after the gap reads every
  // model again from the census three days old.
  const resumed = await census(native, D + 3, previous);
  expect(resumed.models).toEqual(twelve);
  expect(resumed.warnings.at(-1)).toBe(
    "Chaz Read 12 of 12 model pages (gap 12); carried 0.",
  );
  expect(resumed.vins).toEqual(allVins(native));
  previous = resumed.terminal;
  // Daily runs then resume incrementally, past the old six-day carry window,
  // and each reads every model page at the cost of a full read.
  for (let day = D + 4; day <= D + 12; day++) {
    const run = await census(native, day, previous);
    expect(run.models).toEqual(twelve);
    expect(run.requests).toBe(18);
    expect(run.warnings.at(-1)).toBe(
      "Chaz Read 12 of 12 model pages (daily 12); carried 0.",
    );
    expect(run.vins).toEqual(allVins(native));
    previous = run.terminal;
  }
});

test("Chaz fails a run whose model page reads empty but its closing re-read lists its cards", async () => {
  const { native, last } = await healthyYard(D + 2);
  const twelve = ids(12);
  const down = 7;
  const previous = last.terminal;
  // Day D + 3: the daily read answers with an explicit empty page under a
  // badge of 40, and the closing re-read lists all 40 cards again. An
  // unconfirmed empty page must never be published, so the run fails before any
  // callback and the D + 2 census stays the last accepted one.
  native.blips.add(down);
  const before = native.urls.length;
  expect(
    await failing(
      D + 3,
      previous,
      "Closing Chaz model list " + label(down) + " changed",
    ),
  ).toBe(0);
  // The closing re-read is the model's second request of the run.
  expect(
    native.urls
      .slice(before)
      .filter((url) => url === CHAZ_ORIGIN + `/parts/ACURA/${label(down)}/`),
  ).toHaveLength(2);
  // A retry from the last accepted census publishes every donor.
  const retry = await census(native, D + 3, previous);
  expect(retry.models).toEqual(twelve);
  expect(retry.warnings.at(-1)).toBe(
    "Chaz Read 12 of 12 model pages (daily 12); carried 0.",
  );
  expect(retry.vins).toEqual(allVins(native));
});

test("Chaz confirms a persistently short model page at closing and keeps reading it daily", async () => {
  // A dead route (like TOWN & COUNTRY: badge 8, explicit empty page) re-reads
  // identically at closing, so the run passes. Only a normal incremental run
  // confirms it: the cold run does not, so D + 1 reads it again (short) and
  // re-reads it at closing. From then on the confirmed page is read like every
  // other (daily). It repeats its confirmed evidence, so closing no longer
  // re-reads it and a dead route costs no closing GET.
  const native = yard();
  native.rows.set(12, donors(12, 8));
  native.outages.add(12);
  const thirteen = ids(13);
  const dead = new Set(donors(12, 8).map((r) => r[0]));
  const live = () => allVins(native).filter((vin) => !dead.has(vin));
  const cold = await census(native, D, null);
  // contact, arrivals, makes, one menu, 13 models, closing contact, makes and
  // the short model.
  expect(cold.requests).toBe(20);
  expect(cold.models).toEqual([...thirteen, 12]);
  expect(cold.vins).toEqual(live());
  // Day D + 1: the cold run confirmed nothing, so the short page is read
  // again and its closing re-read confirms it.
  const confirmed = await census(native, D + 1, cold.terminal);
  const confirmedReads = reads(thirteen, [[12, "short"]]);
  expect(confirmed.models).toEqual([...confirmedReads.keys(), 12]);
  expect(confirmed.requests).toBe(6 + confirmedReads.size + 1);
  expect(confirmed.warnings.at(-1)).toBe(summary(13, confirmedReads));
  expect(confirmed.vins).toEqual(live());
  let previous = confirmed.terminal;
  for (let day = D + 2; day <= D + 8; day++) {
    const run = await census(native, day, previous);
    const expected = reads(thirteen, []);
    expect(run.models).toEqual(thirteen);
    expect(run.requests).toBe(6 + 13);
    expect(run.warnings.at(-1)).toBe(summary(13, expected));
    expect(run.vins).toEqual(live());
    previous = run.terminal;
  }
});

test("Chaz fails a run whose model pages render empty for a sixth of the models while the menus keep their counts", async () => {
  // A site fault empties two of twelve model pages (the fixture's sixth) on a
  // daily run. The rest stay above the 354 floor, so only badge coverage
  // fails the run on the first broken day, with nothing published.
  const { native, last } = await healthyYard(D + 1);
  const previous = last.terminal;
  native.outages.add(4);
  native.outages.add(9);
  expect(
    await failing(
      D + 2,
      previous,
      "Chaz model pages list 400 of 480 cards promised by today's model counts, below the 92% coverage floor.",
    ),
  ).toBe(0);
  // Once the pages recover, a retry from the same accepted census publishes.
  native.outages.clear();
  const retry = await census(native, D + 2, previous);
  expect(retry.vins).toEqual(allVins(native));
});

test("Chaz re-reads a surplus model page that loses a donor down to its badge, at closing and on every run until the surplus lowers, and skips unchanged confirmed reads", async () => {
  // A badge of 40 whose page lists 41 (a placeholder or surplus row). The cold
  // run sees the surplus unconfirmed, so the first incremental run reads it
  // again (reason short) and confirms it. Each later daily read lists the same
  // 41 cards as that confirmed evidence, so closing skips it. Losing a real donor
  // later leaves exactly 40 cards: equal to the badge, but below the 41 last
  // accepted under that badge, so closing re-reads it. The surplus is sticky:
  // one lower read is not the new truth. The page stays expected at 41 and is
  // read as short (and re-read at closing) on every run until a normal
  // incremental run reads it six days after the first lower read, which
  // lowers the surplus and keeps it as a ceiling. Daily reads that repeat that
  // lowered evidence are not re-read at closing, ceiling or not.
  const native = yard();
  const twelve = ids(12);
  const model = 3;
  const offset = 3;
  /** The stored census evidence for `model` in a terminal cursor. */
  const evidence = (terminal: unknown) => {
    const parsed = ChazCursor.parse(JSON.stringify(terminal));
    if (parsed.phase !== "complete" || !parsed.census)
      throw new Error("Expected a terminal census");
    const found = parsed.census.models.find((m) => m.key === key(model));
    if (!found) throw new Error("Expected census evidence for the model");
    const {
      count,
      expected,
      lowSince,
      readDay,
      ceiling,
      surplusConfirmed,
      confirmed,
    } = found;
    return {
      count,
      expected,
      lowSince,
      readDay,
      ceiling,
      surplusConfirmed,
      confirmed,
    };
  };
  /** A run that read every model once and re-read `model` at closing. */
  const closingRead = (
    run: Awaited<ReturnType<typeof census>>,
    expected: ReadonlyMap<number, string>,
  ) => {
    expect(run.models).toEqual([...twelve, model]);
    expect(run.requests).toBe(6 + 12 + 1);
    expect(run.warnings.at(-1)).toBe(summary(12, expected));
    expect(run.vins).toEqual(allVins(native));
  };
  /** A daily run that read every model once and re-read none at closing. */
  const dailyRead = (run: Awaited<ReturnType<typeof census>>) => {
    expect(run.models).toEqual(twelve);
    expect(run.requests).toBe(6 + 12);
    expect(run.warnings.at(-1)).toBe(summary(12, reads(twelve, [])));
    expect(run.vins).toEqual(allVins(native));
  };
  native.rows.set(model, donors(model, 41));
  native.surplus.set(model, 1);
  const cold = await census(native, D, null);
  // Its 41 cards differ from its badge, so the cold run re-reads it at closing.
  expect(cold.requests).toBe(19);
  // A surplus first seen on a cold read is unconfirmed.
  expect(evidence(cold.terminal)).toEqual({
    count: 40,
    expected: 41,
    lowSince: null,
    readDay: D,
    ceiling: null,
    surplusConfirmed: false,
    confirmed: false,
  });
  // The first incremental run reads it again as short, closing re-reads it,
  // and the same surplus is now confirmed.
  const confirm = await census(native, D + 1, cold.terminal);
  closingRead(confirm, reads(twelve, [[model, "short"]]));
  expect(evidence(confirm.terminal)).toEqual({
    count: 40,
    expected: 41,
    lowSince: null,
    readDay: D + 1,
    ceiling: null,
    surplusConfirmed: true,
    confirmed: false,
  });
  // A confirmed surplus page is read daily; while it repeats its evidence,
  // closing does not re-read it.
  let previous = confirm.terminal;
  for (let day = D + 2; day < D + offset; day++) {
    const run = await census(native, day, previous);
    dailyRead(run);
    previous = run.terminal;
  }
  native.rows.set(model, donors(model, 40));
  native.surplus.delete(model);
  // Its cards changed, so closing re-reads it.
  const dropped = await census(native, D + offset, previous);
  closingRead(dropped, reads(twelve, []));
  // The lower read keeps the surplus and opens its low window.
  expect(evidence(dropped.terminal)).toEqual({
    count: 40,
    expected: 41,
    lowSince: D + offset,
    readDay: D + offset,
    ceiling: null,
    surplusConfirmed: true,
    confirmed: false,
  });
  // Every following run reads it as short and closing re-reads it. Five runs
  // keep the surplus; the run at lowSince + 6 lowers it to the badge and
  // keeps the old surplus as a ceiling.
  previous = dropped.terminal;
  const lowered = D + offset + MODEL_CENSUS_SWEEP_DAYS;
  for (let day = D + offset + 1; day <= lowered; day++) {
    const run = await census(native, day, previous);
    closingRead(run, reads(twelve, [[model, "short"]]));
    expect(evidence(run.terminal)).toEqual(
      day < lowered
        ? {
            count: 40,
            expected: 41,
            lowSince: D + offset,
            readDay: day,
            ceiling: null,
            surplusConfirmed: true,
            confirmed: false,
          }
        : {
            count: 40,
            expected: 40,
            lowSince: null,
            readDay: day,
            ceiling: 1,
            surplusConfirmed: true,
            confirmed: false,
          },
    );
    previous = run.terminal;
  }
  // From then on the lowered page is read daily. It repeats the evidence
  // closing confirmed on the lowering day, so closing skips it while the
  // ceiling stands, until the ceiling expires twelve run days after it was
  // set.
  const expires = lowered + 2 * MODEL_CENSUS_SWEEP_DAYS;
  for (let day = lowered + 1; day <= expires + 2; day++) {
    const run = await census(native, day, previous);
    dailyRead(run);
    expect(evidence(run.terminal)).toEqual({
      count: 40,
      expected: 40,
      lowSince: null,
      readDay: day,
      ceiling: day < expires ? 1 : null,
      surplusConfirmed: true,
      confirmed: false,
    });
    previous = run.terminal;
  }
}, 60_000);

test("Chaz checkpoints reject pages without their reads, accounting and census days that disagree with the plan", async () => {
  const { last } = await healthyYard(D + 1);
  // An incremental day: every model page is due for a read, so no page in a
  // checkpoint may stand in for the previous census without its GET.
  const day = D + 2;
  const previous = last.terminal;
  // Opening: contact, arrivals, makes, menu, then M0 and M1.
  const opening = await Effect.runPromise(
    streamChazInventoryWithRequestGate(
      {
        previousCursor: previous,
        now: () => day * MODEL_CENSUS_DAY_MS,
        maxPages: 6,
        onBatch: () => Effect.void,
      },
      gate,
    ),
  );
  const state = opening.cursor;
  if (state.phase !== "models") throw new Error("Expected a model checkpoint");
  expect(state.pages).toHaveLength(2);
  expect(state.requests).toBe(6);
  // Both pages were read: the checkpoint round-trips as is.
  expect(ChazCursor.checkpoint(state).pages).toEqual(state.pages);
  // Claiming a page without the GET that read it (a carried page) fails.
  expect(() =>
    ChazCursor.checkpoint({ ...state, requests: state.requests - 1 }),
  ).toThrow("request accounting");
  // So does a page dropped while its GET stays counted.
  expect(() =>
    ChazCursor.checkpoint({ ...state, pages: state.pages.slice(0, 1) }),
  ).toThrow("request accounting");
  expect(() =>
    ChazCursor.checkpoint({ ...state, requests: state.requests + 1 }),
  ).toThrow("request accounting");
  expect(() => ChazCursor.checkpoint({ ...state, day: D - 1 })).toThrow(
    "previous census is inconsistent",
  );
  expect(() => ChazCursor.checkpoint({ ...state, day: null })).toThrow(
    "previous census is inconsistent",
  );
  // A forged page needs a matching fingerprint.
  const forged = [record(0, 99)];
  expect(() =>
    ChazCursor.checkpoint({
      ...state,
      pages: [
        { records: forged, hash: chazHash([record(0, 98)]) },
        ...state.pages.slice(1),
      ],
    }),
  ).toThrow("fingerprint changed");
});

test("Chaz starts a warned cold census when a stored census page fails its fingerprint", async () => {
  const { native, cold } = await healthyYard(D);
  const terminal = ChazCursor.parse(JSON.stringify(cold.terminal));
  if (terminal.phase !== "complete" || !terminal.census)
    throw new Error("Expected a terminal census");
  const [first, ...rest] = terminal.census.models;
  if (!first) throw new Error("Expected census evidence");
  // Bypass the codec: a stored page whose hash no longer matches its records.
  const tampered = {
    ...terminal,
    census: {
      ...terminal.census,
      models: [{ ...first, page: { ...first.page, records: [] } }, ...rest],
    },
  };
  const next = await census(native, D + 1, tampered);
  expect(next.models).toHaveLength(12);
  expect(next.warnings[0]).toContain("reading every model page");
  expect(next.vins).toEqual(allVins(native));
});
