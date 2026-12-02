import { expect, test } from "bun:test";
import { VehicleDestination } from "./vehicle-destination.ts";

const base = "https://ario.autorecycler.io";
const legacy = base + "/search?yard=yard%2Fnorth+lot&inv=A%2B%2F%25%26%23";
const canonical = base + "/yard/yard%2Fnorth%20lot?inventory=A%2B%2F%25%26%23";

test.each([legacy, canonical])("opens the same Ario vehicle for %s", (detailsUrl) => {
  expect(VehicleDestination.resolve({ source: "autorecycler", detailsUrl })).toEqual({
    kind: "inventory",
    href: canonical,
    label: "View vehicle",
  });
});

test.each([
  base + "/search?yard=x",
  base + "/search?yard=&inv=id",
  base + "/search?yard=x&inv=%E0%A4",
  base + "/search?yard=..&inv=id",
  base + "/yard/x?inventory=%ZZ",
  base + "/search/other?yard=x&inv=id",
  base + "/yard/?inventory=id",
  "https://ario.autorecycler.io.example/search?yard=x&inv=id",
  "https://login@ario.autorecycler.io/search?yard=x&inv=id",
  "http://ario.autorecycler.io/search?yard=x&inv=id",
])("preserves an unrecognized HTTP link: %s", (detailsUrl) => {
  expect(VehicleDestination.resolve({ source: "autorecycler", detailsUrl })).toEqual({
    kind: "inventory",
    href: detailsUrl,
    label: "View inventory",
  });
});

test.each([null, "not a URL", "javascript:alert(1)"])(
  "suppresses invalid link %s",
  (detailsUrl) => {
    expect(VehicleDestination.resolve({ source: "autorecycler", detailsUrl }).kind).toBe(
      "unavailable",
    );
  },
);

test("preserves other providers' links and labels", () => {
  expect(VehicleDestination.resolve({ source: "pyp", detailsUrl: legacy })).toEqual({
    kind: "inventory",
    href: legacy,
    label: "View inventory",
  });
});

test.each([
  ["https://app.autorecycler.io/details/1773935532436x438609238215098400", "unavailable"],
  [
    "https://a1-metals.com/inventory-v2/a1-metals?make=Ford&model=F-250%20Super%20Duty",
    "manual-search",
  ],
  ["https://ario.autorecycler.io/yard/jdm-automotive-recycling", "manual-search"],
  ["https://a1-metals.com/inventory-v2/a1-metals?make=Ford&model=F-250&row=3", "inventory"],
  ["https://ario.autorecycler.io/yard/other-yard", "inventory"],
] as const)("preserves the production AutoRecycler destination for %s", (detailsUrl, kind) => {
  const destination = VehicleDestination.resolve({ source: "autorecycler", detailsUrl });
  expect(destination.kind).toBe(kind);

  if (destination.kind !== "unavailable") expect(destination.href).toBe(detailsUrl);
});
