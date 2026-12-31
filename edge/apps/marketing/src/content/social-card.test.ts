import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  openGraphImagePath,
  socialCardAssetPath,
  socialCardPath,
  socialCardUrl,
} from "./social-card.ts";

const APPROVED_SOCIAL_CARD_SHA256 =
  "71f077a8a58932f9b41f22b802985ffef118fa092e695f4eef144f3cf39d4cc5";

describe("social card metadata and asset", () => {
  test("exports a versioned social card URL separate from /opengraph-image", () => {
    expect(socialCardAssetPath).toBe("/social-card.png");
    expect(openGraphImagePath).toBe("/opengraph-image");
    expect(socialCardPath).toBe("/social-card-v2.png");
    expect(socialCardUrl).toBe("https://junkyardindex.com/social-card-v2.png");
  });

  test("SiteHead.astro points og:image and twitter:image to socialCardUrl", () => {
    const source = readFileSync(new URL("../components/SiteHead.astro", import.meta.url), "utf8");

    expect(source).toContain('import { socialCardUrl } from "../content/social-card.ts";');
    expect(source).toContain("const image = socialCardUrl;");
    expect(source).toContain('<meta property="og:image" content={image} />');
    expect(source).toContain('<meta name="twitter:image" content={image} />');
    expect(source).not.toContain("/opengraph-image");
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
