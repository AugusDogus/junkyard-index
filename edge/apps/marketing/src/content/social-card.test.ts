import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  bountyOgImagePath,
  bountyOgImageUrl,
  bountyOgToken,
  formatCityState,
  isOgImagePath,
  carMakeOgImagePath,
  carMakeOgImageUrl,
  carModelOgImagePath,
  carModelOgImageUrl,
  ogImagePrefix,
  ogImageVersion,
  openGraphImagePath,
  parseOgImageRoute,
  socialCardAssetPath,
  socialCardPath,
  socialCardUrl,
  yardOgImagePath,
  yardOgImageUrl,
  yardOgImageUrlFromCanonical,
} from "./social-card.ts";

const APPROVED_SOCIAL_CARD_SHA256 =
  "71f077a8a58932f9b41f22b802985ffef118fa092e695f4eef144f3cf39d4cc5";

const SAMPLE_BOUNTY_ID = "550e8400-e29b-41d4-a716-446655440000";

const SAMPLE_BOUNTY_TERMS = {
  status: "open",
  partName: "Driver Side LED Headlight",
  yearMin: 2004,
  yearMax: 2008,
  make: "Ford",
  model: "F-150",
  bountyCents: 15000,
  destinationCity: "Austin",
  destinationState: "TX",
} as const;

describe("social card metadata and asset", () => {
  test("exports a versioned social card URL separate from /opengraph-image", () => {
    expect(socialCardAssetPath).toBe("/social-card.png");
    expect(openGraphImagePath).toBe("/opengraph-image");
    expect(socialCardPath).toBe("/social-card-v2.png");
    expect(socialCardUrl).toBe("https://junkyardindex.com/social-card-v2.png");
    expect(ogImageVersion).toBe("v1");
    expect(ogImagePrefix).toBe("/og/v1");
  });

  test("builds and parses versioned dynamic OG image paths with strict validation", () => {
    const token = bountyOgToken(SAMPLE_BOUNTY_TERMS);
    expect(token).toMatch(/^[0-9a-f]{12}$/u);
    expect(bountyOgToken({ ...SAMPLE_BOUNTY_TERMS, bountyCents: 20000 })).not.toBe(token);
    expect(bountyOgToken({ ...SAMPLE_BOUNTY_TERMS, partName: "Rear Bumper" })).not.toBe(token);
    expect(bountyOgToken({ ...SAMPLE_BOUNTY_TERMS, status: "claimed" })).not.toBe(token);

    expect(bountyOgImagePath(SAMPLE_BOUNTY_ID, SAMPLE_BOUNTY_TERMS)).toBe(
      `/og/v1/bounty/${SAMPLE_BOUNTY_ID}/${token}.png`,
    );
    expect(bountyOgImageUrl(SAMPLE_BOUNTY_ID, SAMPLE_BOUNTY_TERMS)).toBe(
      `https://junkyardindex.com/og/v1/bounty/${SAMPLE_BOUNTY_ID}/${token}.png`,
    );
    expect(bountyOgImageUrl("not-a-uuid", SAMPLE_BOUNTY_TERMS)).toBe(socialCardUrl);

    expect(formatCityState("Austin", "tx")).toBe("Austin, TX");
    expect(formatCityState("Austin", null)).toBe("Austin");
    expect(formatCityState(null, "tx")).toBe("TX");
    expect(formatCityState("  ", "  ")).toBeNull();

    expect(yardOgImagePath("texas", "pick-n-pull-austin")).toBe(
      "/og/v1/yard/texas/pick-n-pull-austin.png",
    );
    expect(yardOgImageUrl("texas", "pick-n-pull-austin")).toBe(
      "https://junkyardindex.com/og/v1/yard/texas/pick-n-pull-austin.png",
    );
    expect(yardOgImageUrlFromCanonical("/junkyards/texas/pick-n-pull-austin")).toBe(
      "https://junkyardindex.com/og/v1/yard/texas/pick-n-pull-austin.png",
    );
    expect(yardOgImageUrlFromCanonical("/junkyards/texas/pick-n-pull-austin/make/ford")).toBe(
      socialCardUrl,
    );
    expect(yardOgImageUrlFromCanonical("/junkyards/texas")).toBe(socialCardUrl);

    expect(carMakeOgImagePath("ford")).toBe("/og/v1/make/ford.png");
    expect(carMakeOgImageUrl("ford")).toBe("https://junkyardindex.com/og/v1/make/ford.png");
    expect(carMakeOgImageUrl("BAD/SLUG")).toBe(socialCardUrl);

    expect(carModelOgImagePath("ford", "f-150")).toBe("/og/v1/model/ford/f-150.png");
    expect(carModelOgImageUrl("ford", "f-150")).toBe(
      "https://junkyardindex.com/og/v1/model/ford/f-150.png",
    );
    expect(carModelOgImageUrl("ford", "../etc")).toBe(socialCardUrl);

    expect(parseOgImageRoute(`/og/v1/bounty/${SAMPLE_BOUNTY_ID}/${token}.png`)).toEqual({
      kind: "bounty",
      id: SAMPLE_BOUNTY_ID,
      token,
    });
    expect(parseOgImageRoute("/og/v1/yard/texas/pick-n-pull-austin.png")).toEqual({
      kind: "yard",
      stateSlug: "texas",
      yardSlug: "pick-n-pull-austin",
    });
    expect(parseOgImageRoute("/og/v1/make/ford.png")).toEqual({
      kind: "make",
      makeSlug: "ford",
    });
    expect(parseOgImageRoute("/og/v1/model/ford/f-150.png")).toEqual({
      kind: "model",
      makeSlug: "ford",
      modelSlug: "f-150",
    });

    for (const invalid of [
      "/og/v1/bounty/not-a-uuid.png",
      `/og/v1/bounty/${SAMPLE_BOUNTY_ID}.png`,
      `/og/v1/bounty/${SAMPLE_BOUNTY_ID}/not-hex-token.png`,
      `/og/v1/bounty/${SAMPLE_BOUNTY_ID}/${token.toUpperCase()}.png`,
      `/og/v1/bounty/${SAMPLE_BOUNTY_ID}/abcdef.png`,
      `/og/v1/bounty/${SAMPLE_BOUNTY_ID.toUpperCase()}/${token}.png`,
      "/og/v1/yard/texas/austin/extra.png",
      "/og/v1/yard/Texas/austin.png",
      "/og/v1/make/../secret.png",
      "/og/v1/make/ford%20focus.png",
      `/og/v1/make/${"a".repeat(81)}.png`,
      "/og/v1/unknown/ford.png",
      "/og/v2/make/ford.png",
      "/social-card-v2.png",
    ]) {
      expect(parseOgImageRoute(invalid)).toBeNull();
    }

    expect(isOgImagePath("/og/v1/make/ford.png")).toBe(true);
    expect(isOgImagePath("/og/v1/make/ford.jpg")).toBe(false);
  });

  test("SiteHead.astro defaults og:image and twitter:image to socialCardUrl and wires dynamic pages", () => {
    const siteHead = readFileSync(new URL("../components/SiteHead.astro", import.meta.url), "utf8");
    const makePage = readFileSync(new URL("../pages/cars/[make].astro", import.meta.url), "utf8");

    const modelPage = readFileSync(
      new URL("../pages/cars/[make]/[model].astro", import.meta.url),
      "utf8",
    );

    const yardShell = readFileSync(
      new URL("../pages/build-data/yard-shell.astro", import.meta.url),
      "utf8",
    );

    expect(siteHead).toContain('import { socialCardUrl } from "../content/social-card.ts";');
    expect(siteHead).toContain("const image = Astro.props.image ?? socialCardUrl;");
    expect(siteHead).toContain('<meta property="og:image" content={image} />');
    expect(siteHead).toContain('<meta name="twitter:image" content={image} />');
    expect(siteHead).not.toContain("/opengraph-image");

    expect(makePage).toContain("ogImage={carMakeOgImageUrl(page.slug)}");
    expect(modelPage).toContain("ogImage={carModelOgImageUrl(make.slug, model.slug)}");
    expect(yardShell).toContain('image="YARD_DOCUMENT_IMAGE"');
  });

  test("public/social-card.png is the approved 1200x630 PNG", () => {
    const bytes = readFileSync(new URL("../../public/social-card.png", import.meta.url));
    const signature = Array.from(bytes.subarray(0, 8));

    expect(signature).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(bytes.subarray(12, 16).toString("ascii")).toBe("IHDR");

    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);

    expect(width).toBe(1200);
    expect(height).toBe(630);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(APPROVED_SOCIAL_CARD_SHA256);
  });
});
