import { expect, test } from "bun:test";
import {
  SEARCH_WINDOWS,
  NEXT_SEARCH_WINDOW,
  parseSearchWindowStart,
} from "./search-observation-period";

test("only registered starts and their canonical path segments identify a window", () => {
  for (const start of SEARCH_WINDOWS) {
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
