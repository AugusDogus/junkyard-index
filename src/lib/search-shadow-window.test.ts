import { expect, test } from "bun:test";
import { shadowStart, shadowSchedule } from "./search-shadow-window";

test("opts into each scheduled period independently and stops at its closing instant", () => {
  const second = "2026-12-03T00:00:00Z";
  const third = "2026-12-05T00:00:00Z";
  const at = Date.parse(third);
  const both = shadowSchedule(undefined, second, third);
  expect(shadowStart(both, at - 1)).toBe(Date.parse(second));
  expect(shadowStart(both, at)).toBe(at);
  expect(shadowStart(both, at + 48 * 3600000)).toBeNull();
  expect(shadowStart(shadowSchedule(undefined, second), at)).toBeNull();
  expect(
    shadowStart(shadowSchedule(undefined, undefined, third), at - 1),
  ).toBeNull();
});
