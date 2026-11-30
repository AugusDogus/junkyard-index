import { expect, test } from "bun:test";
import { YardDetailRoute } from "./yard-detail-route.ts";

const yard = "/junkyards/texas/one-yard";

const catalog = [
  {
    name: "Chevrolet",
    slug: "chevrolet",
    key: "CHEVROLET",
    models: [{ name: "Silverado 1500", slug: "silverado-1500" }],
  },
];

test("resolves make and model aliases and canonicalizes an explicit first page", () => {
  for (const [suffix, expected] of [
    ["/make/chevy/page/1", "/make/chevrolet"],
    ["/make/Chevy/page/2", "/make/chevrolet/page/2"],
    ["/make/chevy/model/silverado1500", "/make/chevrolet/model/silverado-1500"],
    ["/page/1", ""],
  ]) {
    const route = YardDetailRoute.parse(yard + suffix);
    expect(route && YardDetailRoute.resolve(route, catalog)?.canonical).toBe(yard + expected);
  }
});

test("rejects missing and malformed page numbers and keeps model listings on one page", () => {
  for (const suffix of [
    "/page",
    "/page/0",
    "/page/02",
    "/page/10000",
    "/make/ford/model/f-150/page/2",
    "/make/ford/model",
    "/make/ford/page/-1",
  ])
    expect(YardDetailRoute.parse(yard + suffix)).toBeNull();
  const route = YardDetailRoute.parse(yard + "/make/unknown");
  expect(route && YardDetailRoute.resolve(route, catalog)).toBeNull();
});
