import { describe, expect, test } from "bun:test";
import { COMPARE_ARTICLES, GUIDE_ARTICLES, HOWTO_ARTICLES, guideStructuredData } from "./guides.ts";

describe("AEO comparison and guide content", () => {
  test("defines unique paths and valid structured data for every comparison and guide", () => {
    const paths = new Set(GUIDE_ARTICLES.map((article) => article.path));
    expect(paths.size).toBe(GUIDE_ARTICLES.length);
    expect(COMPARE_ARTICLES.length).toBeGreaterThanOrEqual(3);
    expect(HOWTO_ARTICLES.length).toBeGreaterThanOrEqual(2);

    for (const article of GUIDE_ARTICLES) {
      expect(article.metaTitle.length).toBeLessThanOrEqual(70);
      expect(article.description.length).toBeLessThanOrEqual(170);
      expect(article.tldr.length).toBeGreaterThan(80);
      expect(article.faqs.length).toBeGreaterThanOrEqual(3);

      const graph = guideStructuredData(article)["@graph"];
      const types = graph.map((node) => node["@type"]);
      expect(types).toContain("BreadcrumbList");
      expect(types).toContain("Article");
      expect(types).toContain("FAQPage");

      if (article.kind === "guide") {
        expect(types).toContain("HowTo");
      }
    }
  });
});
