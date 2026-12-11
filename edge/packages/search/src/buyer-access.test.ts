import { expect, test } from "bun:test";
import { Schema } from "effect";
import { BuyerAccess, buyerPagination } from "./buyer-access.ts";

test("a free search grant always reads the first 24 vehicles", () => {
  for (const spec of [
    { page: 1, hitsPerPage: 1000 },
    { page: 0, hitsPerPage: 1 },
  ])
    expect(buyerPagination({ tier: "free", hiddenSources: [] }, spec)).toEqual({
      page: 0,
      hitsPerPage: 24,
    });
});

test("Lite and Full retain the requested page and size", () => {
  const requested = { page: 2, hitsPerPage: 24 };

  for (const tier of ["lite", "full"] as const)
    expect(buyerPagination({ tier, hiddenSources: [] }, requested)).toEqual(requested);
});

test("the browser parent grant limits a paid response to 100 vehicles", () => {
  expect(
    buyerPagination({ tier: "full", hiddenSources: [] }, { page: 2, hitsPerPage: 1000 }),
  ).toEqual({
    page: 2,
    hitsPerPage: 100,
  });
});

test("a search grant requires an explicit tier and a known source list", () => {
  const valid = Schema.is(BuyerAccess);
  expect(valid({ tier: "lite", hiddenSources: ["michigantruck"] })).toBe(true);
  expect(valid({ tier: "paid", hiddenSources: [] })).toBe(false);
  expect(valid({ tier: "free" })).toBe(false);
  expect(valid({ tier: "free", hiddenSources: ["unregistered"] })).toBe(false);
});
