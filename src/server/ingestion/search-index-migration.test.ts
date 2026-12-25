import { describe, expect, test } from "bun:test";
import { buildVinFilterValidationRequests } from "./search-index-validation";

describe("search index migration validation", () => {
  test("validates VIN filtering on the primary and every selectable replica", () => {
    const requests = buildVinFilterValidationRequests("1FADP3F29FL123456");
    expect(requests.map((request) => request.indexName)).toEqual([
      "vehicles",
      "vehicles_oldest",
      "vehicles_year_desc",
      "vehicles_year_asc",
      "vehicles_newest",
    ]);
    expect(requests.every((request) => request.query === "1FADP3F2")).toBe(
      true,
    );
    expect(
      requests.every((request) => request.filters.includes("searchTokens:")),
    ).toBe(true);
  });
});
