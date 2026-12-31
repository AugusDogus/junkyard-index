import { expect, test } from "bun:test";
import { projectDirectory, type DirectoryCapture } from "./directory-catalog.ts";

const day = 86_400_000;

function yard(code: string, name: string, departedAt: number | null = null) {
  return {
    source: "pyp",
    code,
    name,
    city: "Atlanta",
    state: "GA",
    metadata: null,
    inventoryUrl: null,
    publishedAt: day,
    departedAt,
  };
}

const capture: DirectoryCapture = {
  capturedAt: 100 * day,
  checkpoint: 1,
  publications: [{ source: "pyp", publishedAt: 99 * day }],
  ownerHidden: [],
  yards: [
    yard("a", "North"),
    yard("b", "North"),
    yard("old", "North", 70 * day),
    yard("empty", "Empty", 40 * day),
    yard("expired", "Gone", 39 * day),
  ],
  counts: [
    { source: "pyp", code: "a", make: "VW", count: 12 },
    { source: "pyp", code: "a", make: "Volkswagen", count: 18 },
    { source: "pyp", code: "b", make: "VW", count: 29 },
  ],
};

test("preserves collision URLs and dormant pages without indexing dormant or thin yard makes", () => {
  const result = projectDirectory(capture);
  expect(result.hubs.length).toBe(5);
  expect(result.hubs[0]).toEqual({ path: "/junkyards/georgia", modified: day });
  expect(result.hubs[1]).toEqual({ path: "/junkyards/georgia/city/atlanta", modified: day });
  const urls = new Set(result.hubs.map((row) => row.path));
  expect(urls.size).toBe(5);
  expect(urls.has("/junkyards/georgia/lkq-pick-your-part-empty-atlanta")).toBe(true);
  expect(result.chains).toEqual([{ path: "/chains/lkq-pick-your-part", modified: 99 * day }]);
  expect(result.makes).toHaveLength(1);
  expect(result.makes[0]?.path).toEndWith("/make/volkswagen");
  expect(result.makes[0]?.modified).toBe(day);
  expect(projectDirectory({ ...capture, ownerHidden: ["pyp"] })).toEqual({
    legacyPypPaths: {},
    hubs: [],
    chains: [],
    makes: [],
  });
});

test("resolves legacy inventory codes only to active PYP yards after assigning shared slugs", () => {
  const yards: DirectoryCapture["yards"] = [
    yard("12", "North"),
    { ...yard("12", "South"), source: "row52" },
    yard("014", "North"),
    yard("15", "Gone", 98 * day),
  ];

  const fixture = { ...capture, yards };
  const { hubs, legacyPypPaths } = projectDirectory(fixture);
  expect(Object.keys(legacyPypPaths).sort()).toEqual(["014", "12"]);
  expect(legacyPypPaths["12"]).not.toBe(legacyPypPaths["014"]);
  expect(hubs.some((entry) => entry.path === legacyPypPaths["12"])).toBe(true);
  expect(projectDirectory({ ...fixture, ownerHidden: ["pyp"] }).legacyPypPaths).toEqual({});
});

test("orders active yard hubs by largest live inventory before dormant pages", () => {
  const fixture: DirectoryCapture = {
    ...capture,
    yards: [yard("small", "Alpha"), yard("large", "Zeta"), yard("empty", "Dormant", 40 * day)],
    counts: [
      { source: "pyp", code: "small", make: "Ford", count: 15 },
      { source: "pyp", code: "large", make: "Ford", count: 400 },
      { source: "pyp", code: "large", make: "Honda", count: 250 },
    ],
  };

  const { hubs } = projectDirectory(fixture);

  expect(hubs.map((entry) => entry.path)).toEqual([
    "/junkyards/georgia",
    "/junkyards/georgia/city/atlanta",
    "/junkyards/georgia/lkq-pick-your-part-zeta-atlanta",
    "/junkyards/georgia/lkq-pick-your-part-alpha-atlanta",
    "/junkyards/georgia/lkq-pick-your-part-dormant-atlanta",
  ]);
});

test("omits yard-make pages under 30 vehicles from sitemap-makes and orders largest counts first", () => {
  const fixture: DirectoryCapture = {
    ...capture,
    yards: [yard("alpha", "Alpha"), yard("zeta", "Zeta")],
    counts: [
      { source: "pyp", code: "alpha", make: "Acura", count: 30 },
      { source: "pyp", code: "alpha", make: "BMW", count: 29 },
      { source: "pyp", code: "zeta", make: "Ford", count: 180 },
      { source: "pyp", code: "alpha", make: "Honda", count: 95 },
    ],
  };

  const { makes } = projectDirectory(fixture);

  expect(makes.map((entry) => entry.path)).toEqual([
    "/junkyards/georgia/lkq-pick-your-part-zeta-atlanta/make/ford",
    "/junkyards/georgia/lkq-pick-your-part-alpha-atlanta/make/honda",
    "/junkyards/georgia/lkq-pick-your-part-alpha-atlanta/make/acura",
  ]);
});
