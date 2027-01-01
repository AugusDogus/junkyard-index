import { bountyOgImageUrl, socialCardUrl } from "@junkyard-index/marketing/social-card";
import { describe, expect, test } from "bun:test";
import { bountiesHead } from "./metadata.ts";

const SAMPLE_BOUNTY_ID = "550e8400-e29b-41d4-a716-446655440000";

describe("bountiesHead", () => {
  test("clean /bounties emits canonical, indexable robots, social cards, and structured data", () => {
    const head = bountiesHead(false);

    expect(head.links).toEqual([{ rel: "canonical", href: "https://junkyardindex.com/bounties" }]);
    expect(head.meta).toContainEqual({ name: "robots", content: "index, follow" });
    expect(head.meta).toContainEqual({
      name: "googlebot",
      content: "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1",
    });
    expect(head.meta).toContainEqual({
      property: "og:url",
      content: "https://junkyardindex.com/bounties",
    });
    expect(head.meta).toContainEqual({
      property: "og:image",
      content: socialCardUrl,
    });
    expect(head.meta).toContainEqual({
      name: "twitter:image",
      content: socialCardUrl,
    });
    expect(head.meta).toContainEqual({
      name: "twitter:card",
      content: "summary_large_image",
    });

    const description = head.meta.find((entry) => "name" in entry && entry.name === "description");
    expect(description && "content" in description ? description.content : "").not.toContain(
      "459 yards",
    );

    expect(head.scripts).toHaveLength(1);
    const ldJson = head.scripts?.[0];
    expect(ldJson?.type).toBe("application/ld+json");

    expect(JSON.parse(ldJson?.children ?? "{}")).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "BreadcrumbList" },
        { "@type": "WebPage", url: "https://junkyardindex.com/bounties" },
      ],
    });
  });

  test("parameterized /bounties without a loaded bounty falls back to shared socialCardUrl", () => {
    const head = bountiesHead(true, null);

    expect(head.links).toEqual([{ rel: "canonical", href: "https://junkyardindex.com/bounties" }]);
    expect(head.meta).toContainEqual({ name: "robots", content: "noindex, follow" });
    expect(head.meta.some((entry) => "name" in entry && entry.name === "googlebot")).toBe(false);
    expect(head.meta).toContainEqual({
      property: "og:url",
      content: "https://junkyardindex.com/bounties",
    });
    expect(head.meta).toContainEqual({ property: "og:image", content: socialCardUrl });
    expect(head.meta).toContainEqual({ name: "twitter:image", content: socialCardUrl });
    expect(head.meta).toContainEqual({
      name: "twitter:card",
      content: "summary_large_image",
    });
    expect(head.scripts).toEqual([]);
  });

  test("focused open bounty emits tokenized bounty OG image, accurate wording, and zero PII", () => {
    const bounty = {
      id: SAMPLE_BOUNTY_ID,
      status: "open" as const,
      partName: "Driver Side LED Headlight",
      yearMin: 2004,
      yearMax: 2008,
      make: "Ford",
      model: "F-150",
      bountyCents: 15000,
      destinationCity: "Austin",
      destinationState: "TX",
    };

    const head = bountiesHead(true, bounty);
    const expectedImage = bountyOgImageUrl(SAMPLE_BOUNTY_ID, bounty);

    expect(head.meta).toContainEqual({ property: "og:image", content: expectedImage });
    expect(head.meta).toContainEqual({ name: "twitter:image", content: expectedImage });
    expect(head.meta).toContainEqual({
      property: "og:url",
      content: `https://junkyardindex.com/bounties?bounty=${SAMPLE_BOUNTY_ID}`,
    });
    expect(head.meta).toContainEqual({
      property: "og:title",
      content: "$150 Bounty: Driver Side LED Headlight (2004-2008 Ford F-150) | Junkyard Index",
    });
    expect(head.meta).toContainEqual({
      property: "og:description",
      content:
        "$150 bounty for a Driver Side LED Headlight (2004-2008 Ford F-150) in Austin, TX on Junkyard Index.",
    });

    const serialized = JSON.stringify(head.meta);
    expect(serialized).not.toContain("Earn $150");
    expect(serialized).toContain("Austin, TX");
    expect(serialized).not.toContain("78701");

    // Price or part edits produce a distinct cache-busting OG image URL.
    const repricedHead = bountiesHead(true, { ...bounty, bountyCents: 20000 });

    const repricedImage = repricedHead.meta.find(
      (entry) => "property" in entry && entry.property === "og:image",
    );

    expect(repricedImage && "content" in repricedImage ? repricedImage.content : "").not.toBe(
      expectedImage,
    );
  });

  test("focused non-open bounty uses neutral part-request wording without soliciting pulls", () => {
    const claimed = {
      id: SAMPLE_BOUNTY_ID,
      status: "claimed" as const,
      partName: "Driver Side LED Headlight Assembly",
      yearMin: 2004,
      yearMax: 2008,
      make: "Ford",
      model: "F-150",
      bountyCents: 15000,
      destinationCity: "Austin",
      destinationState: "TX",
    };

    const head = bountiesHead(true, claimed);

    expect(head.meta).toContainEqual({
      property: "og:title",
      content:
        "Part request: 2004-2008 Ford F-150 Driver Side LED Headlight Assembly | Junkyard Index",
    });
    expect(head.meta).toContainEqual({
      property: "og:description",
      content:
        "Part request: 2004-2008 Ford F-150 Driver Side LED Headlight Assembly (Austin, TX) on Junkyard Index.",
    });

    const serialized = JSON.stringify(head.meta);
    expect(serialized).not.toContain("Earn ");
    expect(serialized).not.toContain("pull bounty");
  });
});
