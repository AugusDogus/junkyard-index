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

test("decodes unreserved parameters before comparing the requested and canonical yard paths", () => {
  const encodedYard = "/junkyards/%74exas/one%2Dyard";

  for (const [encoded, requested, canonical] of [
    ["", "", ""],
    ["/page/%32", "/page/2", "/page/2"],
    ["/page/%31", "/page/1", ""],
    ["/make/%63hevrolet", "/make/chevrolet", "/make/chevrolet"],
    ["/make/%43hevy/page/%32", "/make/Chevy/page/2", "/make/chevrolet/page/2"],
    [
      "/make/%63hevrolet/model/silverado%2d1500",
      "/make/chevrolet/model/silverado-1500",
      "/make/chevrolet/model/silverado-1500",
    ],
  ]) {
    const route = YardDetailRoute.parse(encodedYard + encoded);

    expect(route?.path).toBe(yard + requested);
    expect(route && YardDetailRoute.resolve(route, catalog)?.canonical).toBe(yard + canonical);
  }
});

test("keeps encoded separators and route names out of the yard path grammar", () => {
  for (const invalid of [
    "/junkyards/texas%2Fone-yard",
    "/junkyards/texas/one%2Fyard",
    "/junkyards/%2574exas/one-yard",
    yard + "/p%61ge/2",
    yard + "/page/%30%32",
    yard + "/make/chevrolet/m%6fdel/silverado-1500",
  ])
    expect(YardDetailRoute.parse(invalid)).toBeNull();
});

test("accepts twice-encoded unreserved parameters on dynamic yard models", () => {
  const encoded = "/junkyards/%2574exas/one%252Dyard/make/%2563hevrolet/model/silverado%252d1500";
  const route = YardDetailRoute.parse(encoded);

  expect(route?.path).toBe(yard + "/make/chevrolet/model/silverado-1500");
  expect(route && YardDetailRoute.resolve(route, catalog)?.canonical).toBe(route?.path);

  for (const invalid of [
    yard + "/make/chevrolet/model/silverado%25252d1500",
    yard + "/make/chevrolet/model/silverado%252f1500",
  ]) {
    const route = YardDetailRoute.parse(invalid);

    expect(route?.path).toBe(invalid);
    expect(route && YardDetailRoute.resolve(route, catalog)).toBeNull();
  }
});
