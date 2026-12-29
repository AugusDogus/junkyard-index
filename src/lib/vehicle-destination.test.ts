import { describe, expect, test } from "bun:test";
import { VehicleDestination } from "./vehicle-destination";

test.each(["MO38", "MO09", "OO95"])(
  "Midway manual inventory links retain yard %s",
  (yard) => {
    const href = `https://midwayupull.com/inventory/ANY/ANY/?k=1&id=${yard}&view=table`;
    expect(
      VehicleDestination.resolve({ source: "midway", detailsUrl: href }),
    ).toMatchObject({ kind: "manual-search", href });
  },
);

test.each(["pickerstxk.com", "pickerslongview.com", "pickersreno.com"])(
  "Pickers manual inventory links retain the physical yard %s",
  (host) => {
    const href = `https://${host}/Home/Inventory`;
    expect(
      VehicleDestination.resolve({ source: "pickers", detailsUrl: href }),
    ).toMatchObject({ kind: "manual-search", href });
  },
);

test("Indian River uses the searchable catalog instead of shared paperwork URLs", () => {
  expect(
    VehicleDestination.resolve({
      source: "indianriver",
      detailsUrl: "https://indianriverautosalvage.com/inventory/title-",
    }),
  ).toMatchObject({
    kind: "manual-search",
    href: "https://indianriverautosalvage.com/inventory-3/",
    explanation: expect.stringContaining("VIN or serial number"),
  });
});

test("S&W directs users to its searchable report and preserves the cached-inventory caveat", () => {
  expect(
    VehicleDestination.resolve({ source: "sandw", detailsUrl: null }),
  ).toEqual({
    kind: "manual-search",
    href: "https://www.sandwauto.com/inventory-search",
    label: "Search provider inventory",
    explanation:
      "Search the yard inventory by VIN or stock number, then confirm availability with S&W. The provider may serve cached inventory.",
  });
});

describe("AutoRecycler catalog yards", () => {
  test.each([
    "https://a1-metals.com/inventory-v2/a1-metals?make=Ford&model=F-250&row=3",
    "https://a1-metals.com/inventory-v2/other?make=Ford&model=F-250",
    "https://ario.autorecycler.io/yard/other-yard",
  ])("other links are not taken for a yard search page: %s", (detailsUrl) => {
    expect(
      VehicleDestination.resolve({ source: "autorecycler", detailsUrl }),
    ).toMatchObject({ kind: "inventory", href: detailsUrl });
  });
});

test.each([
  "waco",
  "bryan-college-station",
  "beaumont",
  "baton-rouge",
  "jackson-ms",
])("BYOT %s preserves its yard-specific native search destination", (slug) => {
  const href = `https://www.byotautoparts.com/locations/${slug}/inventory/`;
  expect(
    VehicleDestination.resolve({ source: "byot", detailsUrl: href }),
  ).toMatchObject({
    kind: "manual-search",
    href,
    label: "Search provider inventory",
  });
});
test.each(["FORD", "MERCEDES-BENZ", "LAND ROVER"])(
  "Budget retains the native make partition for %s with explicit manual matching",
  (make) => {
    const href =
      "https://budgetupullit.com/current-inventory/?make=" +
      encodeURIComponent(make) +
      "&model=";
    expect(
      VehicleDestination.resolve({ source: "budget", detailsUrl: href }),
    ).toMatchObject({
      kind: "manual-search",
      href,
      label: "Search provider inventory",
      explanation: expect.stringContaining("VIN, stock number and yard row"),
    });
  },
);
test.each([
  null,
  "https://foreign.test/current-inventory/?make=FORD&model=",
  "https://budgetupullit.com/current-inventory/?make=FORD&model=FOCUS",
])(
  "Budget falls back to the owned public search entry point for %j",
  (detailsUrl) => {
    expect(
      VehicleDestination.resolve({ source: "budget", detailsUrl }),
    ).toMatchObject({
      kind: "manual-search",
      href: "https://budgetupullit.com/current-inventory/",
    });
  },
);
test("Budget links resolve in Safari before 18, which has no URL.parse", () => {
  const parse = Object.getOwnPropertyDescriptor(URL, "parse");
  Reflect.deleteProperty(URL, "parse");
  try {
    const href =
      "https://budgetupullit.com/current-inventory/?make=FORD&model=";
    expect(
      VehicleDestination.resolve({ source: "budget", detailsUrl: href }),
    ).toMatchObject({ kind: "manual-search", href });
    expect(
      VehicleDestination.resolve({ source: "budget", detailsUrl: "not a url" }),
    ).toMatchObject({
      kind: "manual-search",
      href: "https://budgetupullit.com/current-inventory/",
    });
  } finally {
    if (parse) Object.defineProperty(URL, "parse", parse);
  }
});

describe("Ario vehicle links", () => {
  const working =
    "https://ario.autorecycler.io/yard/ez-pull-n-pay-birmingham?inventory=5488528";

  test("yard page vehicle links are kept and labelled as the vehicle", () => {
    expect(
      VehicleDestination.resolve({
        source: "autorecycler",
        detailsUrl: working,
      }),
    ).toEqual({ kind: "inventory", href: working, label: "View vehicle" });
  });

  test.each([
    "https://ario.autorecycler.io/search?yard=ez-pull-n-pay-birmingham",
    "https://ario.autorecycler.io/search?inv=5488528",
    "https://example.com/search?yard=ez-pull-n-pay-birmingham&inv=5488528",
  ])("other links are not rewritten: %s", (detailsUrl) => {
    expect(
      VehicleDestination.resolve({ source: "autorecycler", detailsUrl }),
    ).toMatchObject({ kind: "inventory", href: detailsUrl });
  });
});
