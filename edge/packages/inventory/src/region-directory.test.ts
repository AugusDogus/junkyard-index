import { expect, test } from "bun:test";
import { regionPages } from "./region-directory.ts";

test("counts visible arrivals between both weekly boundaries, using the yard date before observed arrival", () => {
  const day = 86_400_000,
    end = 10 * day,
    start = end - 7 * day;

  const row = { source: "pyp", state: "GA", available: null, observed: start, count: 1 };

  const directory = regionPages({
    capturedAt: end,
    ownerHidden: ["byot"],
    publications: [{ source: "pyp", publishedAt: end }],
    yards: [
      {
        source: "pyp",
        code: "1",
        name: "Atlanta",
        city: "Atlanta",
        state: "GA",
        metadata: null,
        inventoryUrl: null,
        count: 5,
        check: null,
      },
    ],
    arrivals: [
      row,
      { ...row, observed: end },
      { ...row, observed: start - 1 },
      { ...row, observed: end + 1 },
      { ...row, available: new Date(start - 1).toISOString() },
      { ...row, available: "unknown" },
      { ...row, observed: null },
      { ...row, source: "byot" },
      { ...row, source: "brandywine" },
    ],
  });

  expect(directory.regions.map((region) => [region.slug, region.weekly])).toEqual([["georgia", 3]]);
  expect(directory.current).toBe(1);
});
