import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { brandFontUrls } from "./preloads.ts";

const publicCss = readFileSync(new URL("../styles/public.css", import.meta.url), "utf8");
const tokensCss = readFileSync(new URL("../styles/tokens.css", import.meta.url), "utf8");

test("preloads the primary Geist Latin variable font", () => {
  expect(brandFontUrls.length).toBeGreaterThan(0);
  expect(brandFontUrls[0]).toContain("geist-latin-wght-normal");
});

test("declares Next.js-style metric-matched fallback faces and wires them into font tokens", () => {
  expect(publicCss).toContain('font-family: "Geist Fallback";');
  expect(publicCss).toContain("ascent-override: 94.56%;");
  expect(publicCss).toContain("descent-override: 27.76%;");
  expect(publicCss).toContain("size-adjust: 106.28%;");

  expect(publicCss).toContain('font-family: "Ioskeley Mono Fallback";');
  expect(publicCss).toContain("size-adjust: 131.49%;");

  expect(tokensCss).toContain('"Geist Variable", "Geist Fallback"');
  expect(tokensCss).toContain('var(--font-brand), "Ioskeley Mono Fallback"');
});

test("splits each Ioskeley weight into an everyday subset and the characters it leaves out", () => {
  const points = (file: string) => {
    const [, ranges = ""] =
      new RegExp(`${file}\\.woff2"[^}]*?unicode-range:([^;]+);`, "u").exec(publicCss) ?? [];

    return ranges.split(",").flatMap((range) => {
      const [start = 0, end = start] = range
        .trim()
        .slice(2)
        .split("-")
        .map((point) => Number.parseInt(point, 16));

      return Array.from({ length: end - start + 1 }, (_, index) => start + index);
    });
  };

  for (const file of ["IoskeleyMono-Regular", "IoskeleyMono-Medium"]) {
    const everyday = points(file + "-text");
    const all = [...everyday, ...points(file)];

    // The full file maps 373 characters. Each belongs to exactly one face.
    expect(all).toHaveLength(373);
    expect(new Set(all).size).toBe(373);
    expect(String.fromCodePoint(...everyday)).toContain("0123456789");
  }
});
