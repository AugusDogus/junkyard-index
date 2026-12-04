import { expect, test } from "bun:test";
import {
  closeFullModelCensus,
  measureFullModelCensus,
  type PriorModelCensus,
} from "./full-read.ts";

const page = (cards: number) => ({
  hash: "opened",
  records: Array.from({ length: cards }, () => ({})),
});

const previous: PriorModelCensus = {
  day: 2,
  models: [
    {
      key: "model",
      count: 99,
      expected: 101,
      ceiling: null,
      confirmed: false,
      surplusConfirmed: true,
      recheck: false,
      cards: 101,
      identity: "opened",
    },
  ],
};

const control = (cards: number, count = 99) => ({
  key: "model",
  model: { path: "/model", label: "model", count },
  page: page(cards),
});

test("requires same-day short reads first and honors the ordinary closing identity", () => {
  const checked = (cards: number, count = 99, today = previous.day) =>
    closeFullModelCensus([control(cards, count)], previous, today, ({ hash }) => hash);

  expect(checked(101).closing).toEqual([]);
  expect(checked(100, 98).closing).toEqual([0]);
  expect(checked(101, 99, previous.day + 2).closing).toEqual([0]);
  expect(() => checked(95)).toThrow("97% prior");
  expect(() => checked(93, 99, previous.day + 6)).toThrow("95% published");
  expect(checked(95, 99, previous.day + 6).closing).toEqual([0]);
});

test("a closing read can repair coverage before the final census is assessed", () => {
  const short = control(93);
  short.page.hash = "new opening";
  const entries = [short];
  expect(measureFullModelCensus(entries, previous, previous.day, (p) => p.hash).closing).toEqual([
    0,
  ]);
  expect(() => closeFullModelCensus(entries, previous, previous.day, (p) => p.hash)).toThrow("95%");
  entries[0] = control(101);
  expect(() => closeFullModelCensus(entries, previous, previous.day, (p) => p.hash)).not.toThrow();
});
