import { socialCardUrl } from "@junkyard-index/marketing/social-card";
import { describe, expect, test } from "bun:test";
import { bountiesHead } from "./metadata.ts";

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

  test("parameterized /bounties emits noindex, follow with canonical and social cards", () => {
    const head = bountiesHead(true);

    expect(head.links).toEqual([{ rel: "canonical", href: "https://junkyardindex.com/bounties" }]);
    expect(head.meta).toContainEqual({ name: "robots", content: "noindex, follow" });
    expect(head.meta.some((entry) => "name" in entry && entry.name === "googlebot")).toBe(false);
    expect(head.meta).toContainEqual({
      property: "og:url",
      content: "https://junkyardindex.com/bounties",
    });
    expect(head.meta).toContainEqual({
      name: "twitter:card",
      content: "summary_large_image",
    });
    expect(head.scripts).toEqual([]);
  });
});
