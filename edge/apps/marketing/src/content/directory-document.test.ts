import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ChainPages } from "@junkyard-index/inventory/chain-directory";
import type { RegionPages } from "@junkyard-index/inventory/region-directory";
import { renderDirectoryHubPage, renderDirectoryRegionPage } from "./directory-document.ts";

const MARKETING_DIR = resolve(import.meta.dirname, "../..");

const T_LATEST = Date.UTC(2026, 11, 26, 12, 0, 0);
const T_STALE = Date.UTC(2026, 11, 20, 12, 0, 0);

const TEXAS_WRENCH = {
  name: "Wrench-A-Part Belton",
  href: "/junkyards/texas/wrench-a-part-belton",
  city: "Belton",
  state: "TX",
  region: { name: "Texas", country: "US" as const },
  count: 1420,
  service: "Self-service",
  checkedLabel: null,
};

const TEXAS_PNP = {
  name: "PICK-n-PULL San Antonio",
  href: "/junkyards/texas/pick-n-pull-san-antonio",
  city: "San Antonio",
  state: "TX",
  region: { name: "Texas", country: "US" as const },
  count: 1890,
  service: "Self-service",
  checkedLabel: null,
};

const WI_BADGER = {
  name: "Badger Pick-n-Pull",
  href: "/junkyards/wisconsin/badger-pick-n-pull",
  city: "Milwaukee",
  state: "WI",
  region: { name: "Wisconsin", country: "US" as const },
  count: 1120,
  service: "Self-service",
  checkedLabel: null,
};

const FIXTURE_REGIONS: typeof RegionPages.Type = {
  latest: T_LATEST,
  current: 7,
  stale: null,
  regions: [
    {
      name: "New Jersey",
      slug: "new-jersey",
      latest: T_STALE,
      current: 0,
      stale: "Last checked Dec 20",
      weekly: 0,
      yards: [
        {
          name: "Garden State Auto Salvage & Parts",
          href: "/junkyards/new-jersey/garden-state-auto-salvage",
          city: "Newark",
          state: "NJ",
          region: { name: "New Jersey", country: "US" },
          count: 1,
          service: "Full-service",
          checkedLabel: "Last checked Dec 20",
        },
      ],
    },
    {
      name: "New York",
      slug: "new-york",
      latest: T_LATEST,
      current: 1,
      stale: null,
      weekly: 42,
      yards: [
        {
          name: "Empire U-Pull-It",
          href: "/junkyards/new-york/empire-u-pull-it",
          city: "Buffalo",
          state: "NY",
          region: { name: "New York", country: "US" },
          count: 850,
          service: "Self-service",
          checkedLabel: null,
        },
        {
          name: "Hudson Valley Salvage",
          href: "/junkyards/new-york/hudson-valley-salvage",
          city: "Buffalo",
          state: "NY",
          region: { name: "New York", country: "US" },
          count: 320,
          service: null,
          checkedLabel: "Last checked Dec 20",
        },
      ],
    },
    {
      name: "Texas",
      slug: "texas",
      latest: T_LATEST,
      current: 3,
      stale: null,
      weekly: 315,
      yards: [
        TEXAS_WRENCH,
        TEXAS_PNP,
        {
          name: "Alamo Auto Parts",
          href: "/junkyards/texas/alamo-auto-parts",
          city: "San Antonio",
          state: "TX",
          region: { name: "Texas", country: "US" },
          count: 640,
          service: "Full-service",
          checkedLabel: null,
        },
      ],
    },
    {
      name: "Wisconsin",
      slug: "wisconsin",
      latest: T_LATEST,
      current: 2,
      stale: null,
      weekly: 88,
      yards: [
        WI_BADGER,
        {
          name: "Norb's Auto Salvage",
          href: "/junkyards/wisconsin/norbs-auto-salvage",
          city: "Denmark",
          state: "WI",
          region: { name: "Wisconsin", country: "US" },
          count: 540,
          service: "Full-service",
          checkedLabel: null,
        },
      ],
    },
  ],
};

const FIXTURE_CHAINS: typeof ChainPages.Type = [
  {
    name: "Wrench-A-Part",
    slug: "wrench-a-part",
    latest: T_LATEST,
    current: 1,
    stale: null,
    yards: [TEXAS_WRENCH],
  },
  {
    name: "PICK-n-PULL",
    slug: "pick-n-pull",
    latest: T_LATEST,
    current: 2,
    stale: null,
    yards: [TEXAS_PNP, WI_BADGER],
  },
];

function extractTitle(html: string): string {
  return html.match(/<title>([^<]*)<\/title>/u)?.[1] ?? "";
}

function extractMeta(html: string, attr: "name" | "property", key: string): string {
  const re = new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`, "u");

  return html.match(re)?.[1] ?? "";
}

function extractCanonical(html: string): string {
  return html.match(/<link\s+rel="canonical"\s+href="([^"]*)"/u)?.[1] ?? "";
}

function extractJsonLd(html: string): string {
  return html.match(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/u)?.[1] ?? "";
}

function extractHrefs(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>/gu)].map((match) => match[1] ?? "");
}

function extractMainHtml(html: string): string {
  return html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/u)?.[1] ?? "";
}

function normalizeHtml(html: string): string {
  return html.replace(/\s+/gu, " ").replace(/>\s+</gu, "><").trim();
}

describe("directory-document Astro parity", () => {
  test("matches Astro-prerendered HTML across /junkyards and Texas, Wisconsin, New York, New Jersey", () => {
    const tmpBase = join(MARKETING_DIR, ".astro");
    mkdirSync(tmpBase, { recursive: true });
    const outDir = mkdtempSync(join(tmpBase, "parity-dist-"));

    try {
      const build = Bun.spawnSync(["bunx", "astro", "build", "--outDir", outDir], {
        cwd: MARKETING_DIR,
        env: {
          ...process.env,
          REGION_PAGES: JSON.stringify(FIXTURE_REGIONS),
          CHAIN_PAGES: JSON.stringify(FIXTURE_CHAINS),
          DIRECTORY_BUILD_GENERATED_AT: String(T_LATEST),
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      if (build.exitCode !== 0) {
        throw new Error(
          `astro build failed (${build.exitCode}):\n${build.stderr.toString()}\n${build.stdout.toString()}`,
        );
      }

      const shell = readFileSync(join(outDir, "build-data/directory-shell/index.html"), "utf8");

      const metaText = readFileSync(join(outDir, "build-data/directory-build-meta.json"), "utf8");

      expect(metaText).toBe(
        JSON.stringify({ version: 1, generatedAt: T_LATEST, latest: T_LATEST }),
      );

      // 1. Compare /junkyards hub page
      const astroHub = readFileSync(join(outDir, "junkyards/index.html"), "utf8");

      const renderedHub = renderDirectoryHubPage(shell, {
        pages: FIXTURE_REGIONS,
        chains: FIXTURE_CHAINS,
      });

      if (renderedHub === null) throw new Error("Expected renderedHub HTML");

      expect(extractTitle(renderedHub)).toBe(extractTitle(astroHub));
      expect(extractCanonical(renderedHub)).toBe(extractCanonical(astroHub));
      expect(extractMeta(renderedHub, "name", "description")).toBe(
        extractMeta(astroHub, "name", "description"),
      );
      expect(extractMeta(renderedHub, "property", "og:title")).toBe(
        extractMeta(astroHub, "property", "og:title"),
      );
      expect(extractMeta(renderedHub, "property", "og:url")).toBe(
        extractMeta(astroHub, "property", "og:url"),
      );
      expect(extractJsonLd(renderedHub)).toEqual(extractJsonLd(astroHub));
      expect(extractHrefs(renderedHub)).toEqual(extractHrefs(astroHub));
      expect(normalizeHtml(extractMainHtml(renderedHub))).toBe(
        normalizeHtml(extractMainHtml(astroHub)),
      );
      expect(renderedHub.match(/href="\/junkyards"[^>]*aria-current="page"/gu)).toHaveLength(2);

      // 2. Compare each state page: Texas, Wisconsin, New York, New Jersey
      for (const region of FIXTURE_REGIONS.regions) {
        const astroState = readFileSync(
          join(outDir, `junkyards/${region.slug}/index.html`),
          "utf8",
        );

        const renderedState = renderDirectoryRegionPage(shell, region);

        if (renderedState === null) throw new Error(`Expected rendered HTML for ${region.slug}`);

        expect(extractTitle(renderedState)).toBe(extractTitle(astroState));
        expect(extractCanonical(renderedState)).toBe(extractCanonical(astroState));
        expect(extractMeta(renderedState, "name", "description")).toBe(
          extractMeta(astroState, "name", "description"),
        );
        expect(extractMeta(renderedState, "property", "og:title")).toBe(
          extractMeta(astroState, "property", "og:title"),
        );
        expect(extractMeta(renderedState, "property", "og:url")).toBe(
          extractMeta(astroState, "property", "og:url"),
        );
        expect(extractJsonLd(renderedState)).toEqual(extractJsonLd(astroState));
        expect(extractHrefs(renderedState)).toEqual(extractHrefs(astroState));
        expect(normalizeHtml(extractMainHtml(renderedState))).toBe(
          normalizeHtml(extractMainHtml(astroState)),
        );
        expect(renderedState.match(/href="\/junkyards"[^>]*aria-current="true"/gu)).toHaveLength(2);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);
});
