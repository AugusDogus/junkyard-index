import { expect, test } from "bun:test";
import { topIndexableModels, type MakePage } from "./make-catalog.ts";

function makeFixture(
  slug: string,
  name: string,
  indexable: boolean,
  models: MakePage["models"],
): MakePage {
  return {
    key: name.toUpperCase(),
    slug,
    name,
    count: models.reduce((sum, m) => sum + m.count, 0) || 1,
    indexable,
    latest: null,
    current: 1,
    stale: null,
    totalYards: 10,
    models,
    topYards: [],
  };
}

test("topIndexableModels returns largest indexable models first and skips non-indexable entries", () => {
  const pages: MakePage[] = [
    makeFixture("acura", "Acura", true, [
      {
        name: "TL",
        slug: "tl",
        title: "Acura TL",
        count: 600,
        minYear: 1999,
        maxYear: 2014,
        indexable: true,
      },
      {
        name: "NSX",
        slug: "nsx",
        title: "Acura NSX",
        count: 5,
        minYear: 1995,
        maxYear: 2002,
        indexable: false,
      },
    ]),
    makeFixture("ford", "Ford", true, [
      {
        name: "F-150",
        slug: "f-150",
        title: "Ford F-150",
        count: 14955,
        minYear: 1968,
        maxYear: 2026,
        indexable: true,
      },
      {
        name: "Focus",
        slug: "focus",
        title: "Ford Focus",
        count: 4200,
        minYear: 2000,
        maxYear: 2018,
        indexable: true,
      },
    ]),
    makeFixture("rare-make", "Rare Make", false, [
      {
        name: "Ghost",
        slug: "ghost",
        title: "Rare Make Ghost",
        count: 99999,
        minYear: 2010,
        maxYear: 2020,
        indexable: true,
      },
    ]),
  ];

  expect(topIndexableModels(pages, 2)).toEqual([
    { title: "Ford F-150", href: "/cars/ford/f-150", count: 14955 },
    { title: "Ford Focus", href: "/cars/ford/focus", count: 4200 },
  ]);
});
