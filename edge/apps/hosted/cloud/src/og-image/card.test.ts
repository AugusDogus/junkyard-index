import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  buildOgSvg,
  cardHasSupportedGlyphs,
  escapeXml,
  hasSupportedOgGlyphs,
  OG_HEIGHT,
  OG_WIDTH,
  sanitizeOgText,
  wrapLines,
  type OgCard,
} from "./card.ts";
import { buildMakeOgCard, buildModelOgCard, buildYardOgCard } from "./drawing-select.ts";
import { renderOgCardToPng, renderOgSvgToPng } from "./render.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function assertValid1200x630Png(bytes: Uint8Array) {
  expect(Array.from(bytes.subarray(0, 8))).toEqual(PNG_SIGNATURE);
  expect(Buffer.from(bytes.subarray(12, 16)).toString("ascii")).toBe("IHDR");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(16)).toBe(OG_WIDTH);
  expect(view.getUint32(20)).toBe(OG_HEIGHT);
}

const drawingsDir = path.resolve(
  import.meta.dir,
  "../../../../marketing/dist/client/build-data/drawings",
);

const drawingAssets = {
  fetch: async (request: Request) => {
    const pathname = new URL(request.url).pathname;

    if (pathname.startsWith("/build-data/drawings/")) {
      const full = path.join(drawingsDir, path.basename(pathname));

      try {
        return new Response(readFileSync(full, "utf8"), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      } catch {
        return new Response(null, { status: 404 });
      }
    }

    return new Response(null, { status: 404 });
  },
};

const ORIGIN = new URL("https://junkyardindex.com");

describe("OG SVG card builder and resvg PNG renderer", () => {
  test("escapes XML special characters and strips control, noncharacter, surrogate, and bidi chars", () => {
    expect(sanitizeOgText("Hello\u0000\u0007\n\t  World")).toBe("Hello World");
    expect(sanitizeOgText("A\uFFFE\uFFFFB")).toBe("AB");
    expect(sanitizeOgText("A\uD800B\uDC00C")).toBe("ABC");
    expect(sanitizeOgText("Ford \u202EF-150\u202C \u2066XL\u2069 \u200E\u200F\u061C")).toBe(
      "Ford F-150 XL",
    );
    expect(escapeXml(`<script>alert("x") & 'y'</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;) &amp; &apos;y&apos;&lt;/script&gt;",
    );

    const svg = buildOgSvg({
      kind: "bounty",
      partName: `<img src=x onerror="alert(1)"> & Front Bumper\u0000\uFFFE\u202E`,
      yearMin: 2005,
      yearMax: 2009,
      make: "Ford & Co",
      model: "F-150 <XL>",
      bountyCents: 12500,
      city: "San José",
      state: "CA",
    });

    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("<img");
    expect(svg).not.toContain("\uFFFE");
    expect(svg).not.toContain("\u202E");
    expect(svg).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(svg).toContain("&amp;");
    expect(svg).toContain("Front");
    expect(svg).toContain("Bumper");
    expect(svg).toContain("Ford &amp; Co F-150 &lt;XL&gt;");
  });

  test("detects characters outside the embedded Geist Latin subset", () => {
    expect(hasSupportedOgGlyphs("2004-2008 Ford F-150 (San José, CA) $150")).toBe(true);
    expect(hasSupportedOgGlyphs("San Jose\u0301")).toBe(true);
    expect(hasSupportedOgGlyphs("Part 🚗")).toBe(false);
    expect(hasSupportedOgGlyphs("東京ヘッドライト")).toBe(false);
    expect(hasSupportedOgGlyphs("Москва")).toBe(false);
    expect(hasSupportedOgGlyphs("العربية")).toBe(false);
    expect(hasSupportedOgGlyphs("Łódź")).toBe(false);
    expect(hasSupportedOgGlyphs("Škoda")).toBe(false);
    expect(hasSupportedOgGlyphs("Győr")).toBe(false);

    expect(
      cardHasSupportedGlyphs({
        kind: "bounty",
        partName: "Škoda Headlight",
        yearMin: 2010,
        yearMax: 2014,
        make: "Ford",
        model: "Focus",
        bountyCents: 10000,
        city: "Austin",
        state: "TX",
      }),
    ).toBe(false);
  });

  test("clamps long digit runs without overflowing and preserves state suffix on long cities", () => {
    const longDigits = "0123456789".repeat(6);
    const wrapped = wrapLines(longDigits, 1060, 48, 2, true);
    expect(wrapped.length).toBe(2);
    expect(wrapped[0]?.length).toBeLessThanOrEqual(32);

    const longOnes = "1".repeat(80);
    const wrappedOnes = wrapLines(longOnes, 1060, 48, 2, true);
    expect(wrappedOnes.length).toBe(2);
    expect(wrappedOnes[0]?.length).toBeLessThanOrEqual(46);

    const longCitySvg = buildOgSvg({
      kind: "bounty",
      partName: "Tailgate Latch Assembly",
      yearMin: 2004,
      yearMax: 2008,
      make: "Ford",
      model: "F-150",
      bountyCents: 15000,
      city: "Rancho Cucamonga",
      state: "CA",
    });

    expect(longCitySvg).toMatch(/Rancho [A-Za-z ]+\.\.\., CA/u);
    expect(longCitySvg).not.toContain("Rancho Cucamonga,...");
  });

  test("wraps and clamps 120-char part names and 80-char yard names cleanly", () => {
    const longPart =
      "OEM Complete Rear Differential Axle Assembly with 3.73 Limited Slip Carrier, Disc Brake Calipers, and ABS Wheel Speed Sensors";

    expect(longPart.length).toBeGreaterThanOrEqual(120);

    const partLines = wrapLines(longPart, 1060, 48, 3, true);
    expect(partLines.length).toBeLessThanOrEqual(3);
    expect(partLines.at(-1)?.endsWith("...")).toBe(true);

    const longYard =
      "All-American Self-Service Automotive Salvage Recycling and Used Parts Supercenter";

    expect(longYard.length).toBeGreaterThanOrEqual(80);

    const yardLines = wrapLines(longYard, 1060, 48, 2, true);
    expect(yardLines.length).toBeLessThanOrEqual(2);
  });

  test("renders valid 1200x630 PNGs for bounty, yard, model, and make cards with zero PII or stale counts", async () => {
    const bountyCard: OgCard = {
      kind: "bounty",
      partName: "Driver Side LED Headlight Assembly",
      yearMin: 2004,
      yearMax: 2008,
      make: "Ford",
      model: "F-150",
      bountyCents: 15000,
      city: "Austin",
      state: "TX",
    };

    const bountySvg = buildOgSvg(bountyCard);
    expect(bountySvg).toContain("$150");
    expect(bountySvg).toContain("Driver Side LED Headlight");
    expect(bountySvg).toContain("Assembly");
    expect(bountySvg).toContain("2004-2008 Ford F-150");
    expect(bountySvg).toContain("Austin, TX");
    expect(bountySvg).not.toMatch(/\b\d{5}\b/u);

    assertValid1200x630Png(await renderOgCardToPng(bountyCard));

    // Bounty with missing city/state omits the location column cleanly.
    const noLocationSvg = buildOgSvg({
      ...bountyCard,
      city: null,
      state: null,
    });

    expect(noLocationSvg).not.toContain("LOCATION");
    assertValid1200x630Png(await renderOgSvgToPng(noLocationSvg));

    const yardCard = await Effect.runPromise(
      buildYardOgCard(
        {
          name: "Pick-n-Pull Austin",
          city: "Austin",
          state: "TX",
          yardKey: "picknpull:austin",
        },
        drawingAssets,
        ORIGIN,
      ),
    );

    expect(yardCard).not.toBeNull();

    if (!yardCard) throw new Error("Expected yardCard");

    const yardSvg = buildOgSvg(yardCard);
    expect(yardSvg).toContain("Pick-n-Pull Austin");
    expect(yardSvg).toContain("Austin, TX");
    expect(yardSvg).toContain('id="si-h-');
    expect(yardSvg).not.toContain("<image");
    assertValid1200x630Png(await renderOgCardToPng(yardCard));

    const modelCard = await Effect.runPromise(
      buildModelOgCard(
        {
          make: { name: "Ford", slug: "ford" },
          model: {
            name: "F-150",
            slug: "f-150",
            title: "Ford F-150",
            count: 9999,
            minYear: 2004,
            maxYear: 2014,
            indexable: true,
          },
          yards: [],
          arrivals: [],
          siblings: [],
          bodyTypes: { sample: "crew" },
        },
        drawingAssets,
        ORIGIN,
      ),
    );

    expect(modelCard).not.toBeNull();

    if (!modelCard) throw new Error("Expected modelCard");

    const modelSvg = buildOgSvg(modelCard);
    expect(modelSvg).toContain("Ford F-150");
    expect(modelSvg).toContain('class="si-paint');
    expect(modelSvg).toContain('class="si-tire"');
    expect(modelSvg).not.toContain("9999");
    expect(modelSvg).not.toContain("9,999");
    assertValid1200x630Png(await renderOgCardToPng(modelCard));

    const unknownBodyModelCard = await Effect.runPromise(
      buildModelOgCard(
        {
          make: { name: "Obscure Motors", slug: "obscure-motors" },
          model: {
            name: "Prototype X",
            slug: "prototype-x",
            title: "Obscure Motors Prototype X",
            count: 1,
            minYear: 2010,
            maxYear: 2012,
            indexable: true,
          },
          yards: [],
          arrivals: [],
          siblings: [],
          bodyTypes: {},
        },
        drawingAssets,
        ORIGIN,
      ),
    );

    expect(unknownBodyModelCard).not.toBeNull();

    if (!unknownBodyModelCard) throw new Error("Expected unknownBodyModelCard");

    expect(buildOgSvg(unknownBodyModelCard)).toContain('class="si-cloth"');

    const makeCard = await Effect.runPromise(
      buildMakeOgCard(
        {
          key: "ford",
          name: "Ford",
          slug: "ford",
          count: 8888,
          current: 312,
          stale: null,
          totalYards: 312,
          latest: null,
          indexable: true,
          models: [
            {
              name: "F-150",
              slug: "f-150",
              title: "Ford F-150",
              count: 400,
              minYear: 1997,
              maxYear: 2018,
              indexable: true,
            },
            {
              name: "Explorer",
              slug: "explorer",
              title: "Ford Explorer",
              count: 350,
              minYear: 1995,
              maxYear: 2018,
              indexable: true,
            },
            {
              name: "Mustang",
              slug: "mustang",
              title: "Ford Mustang",
              count: 250,
              minYear: 2005,
              maxYear: 2014,
              indexable: true,
            },
          ],
          topYards: [],
        },
        drawingAssets,
        ORIGIN,
      ),
    );

    expect(makeCard).not.toBeNull();

    if (!makeCard) throw new Error("Expected makeCard");

    const makeSvg = buildOgSvg(makeCard);
    const makeTextNodes = [...makeSvg.matchAll(/<text[^>]*>([^<]*)<\/text>/gu)].map((m) => m[1]);
    expect(makeTextNodes).toContain("Ford");
    expect(makeTextNodes.join(" ")).not.toContain("8888");
    expect(makeTextNodes.join(" ")).not.toContain("8,888");
    expect(makeTextNodes.join(" ")).not.toContain("312");
    expect(makeSvg).toContain('id="t0-o-');
    expect(makeSvg).toContain('id="t1-o-');
    expect(makeSvg).toContain('id="t2-o-');
    expect(makeSvg).toContain("scale(0.680 0.680)");
    assertValid1200x630Png(await renderOgCardToPng(makeCard));

    // Missing drawing assets return null instead of rendering an empty yard.
    const emptyAssets = { fetch: async () => new Response(null, { status: 404 }) };

    expect(
      await Effect.runPromise(
        buildModelOgCard(
          {
            make: { name: "Ford", slug: "ford" },
            model: {
              name: "F-150",
              slug: "f-150",
              title: "Ford F-150",
              count: 10,
              minYear: 2004,
              maxYear: 2014,
              indexable: true,
            },
            yards: [],
            arrivals: [],
            siblings: [],
            bodyTypes: { sample: "crew" },
          },
          emptyAssets,
          ORIGIN,
          new Map(),
        ),
      ),
    ).toBeNull();
  });
});
