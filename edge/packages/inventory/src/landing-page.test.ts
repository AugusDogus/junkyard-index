import { expect, test } from "bun:test";
import {
  LandingArrivalInput,
  LandingYardInput,
  landingArrivals,
  landingYards,
} from "./landing-page.ts";

const yard: typeof LandingYardInput.Type = {
  source: "denton",
  code: "north",
  name: "North Yard",
  city: "Omaha",
  state: "NE",
  lat: 41.2,
  lng: -95.9,
  count: 3,
  inventoryUrl: null,
  email: null,
  metadata: null,
};

const arrival: typeof LandingArrivalInput.Type = {
  year: 2005,
  make: "Toyota",
  model: "Camry",
  source: "denton",
  locationCode: "north",
  city: "Omaha",
  state: "NE",
  imageUrl: null,
  indexedAt: 0,
  checkedAt: 0,
  checkUnknown: false,
};

test("yards with no metadata keep their coordinates, count and inventory destination", () => {
  const [mapped] = landingYards([yard]);
  expect(mapped).toMatchObject({
    lat: yard.lat,
    lng: yard.lng,
    name: yard.name,
    vehicleCount: 3,
    path: { href: "/junkyards/nebraska/north-yard-omaha" },
    email: null,
  });
});

test("the homepage favors photographed cars and distinct models and yards before repeats", () => {
  const other = { ...yard, code: "south", name: "South Yard" };
  const yards = landingYards([yard, other]);

  const rows = [
    arrival,
    { ...arrival, model: "Corolla", imageUrl: "https://example.org/corolla" },
    { ...arrival, model: "Crown", imageUrl: "https://example.org/crown" },
    {
      ...arrival,
      model: "RAV4",
      locationCode: "south",
      imageUrl: "https://example.org/rav4",
      checkUnknown: true,
    },
    { ...arrival, model: "Camry", imageUrl: "https://example.org/camry" },
  ];

  const published = landingArrivals(rows, yards, 2 * 86400000);
  expect(published.map(({ model }) => model)).toEqual([
    "Corolla",
    "RAV4",
    "Crown",
    "Camry",
    "Camry",
  ]);
  expect(published[1]?.lastChecked).toBe("Last check unknown");
  expect(published[0]?.lastChecked).toBe("Last checked 2 days ago");
  expect(published[0]?.yardHref).toBe(yards[0]?.path?.href ?? null);
  expect(published.at(-1)?.imageUrl).toBeNull();
});
