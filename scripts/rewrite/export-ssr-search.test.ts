import { expect, test } from "bun:test";
import { decodeSsrHour } from "./export-ssr-search";
const from = 1800000000000;
const record = {
  version: 1,
  path: "signed-in-ssr",
  sentAt: from,
  receivedAt: from + 10,
  batch: { version: 1, sentAt: from, kind: "unpaired" },
} as const;
test("exports only typed trusted SSR evidence in its physical send hour", () => {
  expect(
    decodeSsrHour(
      [[JSON.stringify(record)], ["batch", "1", "capacity", "2"]],
      from,
    ),
  ).toEqual({ from, capacity: 2, records: [record] });
  for (const bad of [
    [[{ ...record, user: "private" }], ["batch", "1"]],
    [[record], ["batch", "2"]],
    [[record], ["batch", "1", "batch", "1"]],
    [[{ ...record, path: "browser" }], ["batch", "1"]],
  ])
    expect(() => decodeSsrHour(bad, from)).toThrow();
  expect(() =>
    decodeSsrHour([[record], ["batch", "1"]], from + 3600000),
  ).toThrow();
});
