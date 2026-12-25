import { expect, test } from "bun:test";
import {
  AFTER_FULL,
  ALL,
  DAILY,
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

test("Jim's Import reads every model on every run, even across missed runs", async () => {
  const { native, cold } = await coldStart();
  const previous = cold.terminal;
  expect(confirmed(previous)).toEqual([]);
  expect(unconfirmedSurplus(previous)).toEqual(SURPLUS);
  // Skip day 601 and 602 entirely, then run daily.
  let last = previous;
  for (const day of [603, 604, 605, 606]) {
    const run = await census(native, day, last);
    // Day 603 follows missed runs, so it reads every model as a gap run and
    // confirms no short page and no surplus. Day 604 is the first normal
    // incremental run: it reads the short and surplus pages as short, its
    // closing re-reads them, and those confirmations are stored. Later days
    // read every page daily; each mismatched page repeats its confirmed
    // evidence, so closing re-reads none.
    expectFullRead(
      run,
      day === 603 ? ALL.map(() => "gap") : day === 604 ? AFTER_FULL : DAILY,
      day <= 604 ? MISMATCHED : [],
    );
    expect(run.vins).toEqual(native.vins());
    expect(evidenceOf(run.terminal).every((m) => m.readDay === day)).toBe(true);
    expect(confirmed(run.terminal)).toEqual(day === 603 ? [] : SHORT);
    expect(unconfirmedSurplus(run.terminal)).toEqual(
      day === 603 ? SURPLUS : [],
    );
    last = run.terminal;
  }
}, 300_000);
