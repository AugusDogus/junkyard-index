import { expect, test } from "bun:test";
import {
  FIRST_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
  parseSearchWindowStart,
} from "./search-observation-period";

test("only the two registered starts and their canonical path segments identify a window", () => {
  for (const start of [FIRST_SEARCH_WINDOW, NEXT_SEARCH_WINDOW] as const) {
    expect(parseSearchWindowStart(start)).toBe(start);
    expect(parseSearchWindowStart(String(start))).toBe(start);
  }
  for (const input of [
    null,
    undefined,
    {},
    0,
    NEXT_SEARCH_WINDOW + 1,
    "01796256000000",
    "1796256000000 ",
    "2026-12-03T00:00:00Z",
  ]) {
    expect(parseSearchWindowStart(input)).toBeNull();
  }
});
