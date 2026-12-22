import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const templates = [
  "ChainPage.astro",
  "CityPage.astro",
  "RegionPage.astro",
  "../pages/cars/[make]/[model].astro",
  "../pages/cars/[...publication].astro",
] as const;

describe("mobile directory link lists stay single-column below sm", () => {
  for (const relativePath of templates) {
    test(`${relativePath} does not force 2-column link lists below sm:`, () => {
      const source = readFileSync(resolve(import.meta.dir, relativePath), "utf8");
      const listTags = source.match(/<ul\b[\s\S]*?>/gu) ?? [];

      expect(listTags.length).toBeGreaterThan(0);

      for (const tag of listTags) {
        expect(tag).not.toMatch(/(?<![:\w-])(?:grid-cols-2|columns-2)\b/u);
      }
    });
  }
});
