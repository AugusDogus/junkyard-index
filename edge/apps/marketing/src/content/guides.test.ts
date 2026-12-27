import { describe, expect, test } from "bun:test";
import { GUIDE_ARTICLES, guideStructuredData } from "./guides.ts";

const competitorPattern = /\b(?:row52|car-part(?:\.com)?)\b/iu;

describe("AEO guide content", () => {
  test("defines unique paths, valid structured data, and no competitor mentions", () => {
    const paths = new Set(GUIDE_ARTICLES.map((article) => article.path));
    expect(paths.size).toBe(GUIDE_ARTICLES.length);
    expect(GUIDE_ARTICLES.length).toBeGreaterThanOrEqual(2);

    for (const article of GUIDE_ARTICLES) {
      expect(article.path.startsWith("/guides/")).toBe(true);
      expect(article.metaTitle.length).toBeLessThanOrEqual(70);
      expect(article.description.length).toBeLessThanOrEqual(170);
      expect(article.tldr.length).toBeGreaterThan(80);
      expect(article.faqs.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(article)).not.toMatch(competitorPattern);

      const graph = guideStructuredData(article)["@graph"];
      const types = graph.map((node) => node["@type"]);
      expect(types).toContain("BreadcrumbList");
      expect(types).toContain("Article");
      expect(types).toContain("HowTo");
      expect(types).toContain("FAQPage");
    }
  });
});
