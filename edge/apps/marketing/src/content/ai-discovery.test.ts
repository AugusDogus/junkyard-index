import { expect, test } from "bun:test";
import { buildLlmsTxt } from "../pages/llms.txt.ts";
import { buildRobotsTxt } from "../pages/robots.txt.ts";

test("robots.txt explicitly permits major AI search crawlers on public inventory pages", () => {
  const txt = buildRobotsTxt();

  for (const bot of [
    "OAI-SearchBot",
    "ChatGPT-User",
    "Claude-SearchBot",
    "ClaudeBot",
    "PerplexityBot",
  ]) {
    expect(txt).toContain(`User-Agent: ${bot}\nAllow: /\nDisallow: /api/`);
  }

  expect(txt).toContain("User-Agent: *\nAllow: /");
  expect(txt).toContain("Sitemap: https://junkyardindex.com/sitemap.xml");
  expect(txt).toContain("Sitemap: https://junkyardindex.com/cars/sitemap.xml");
  expect(txt).toContain("Sitemap: https://junkyardindex.com/junkyards/sitemap.xml");
});

test("llms.txt advertises /mcp, WebMCP, and guide pages without naming competitors", () => {
  const txt = buildLlmsTxt();

  expect(txt).toContain("https://junkyardindex.com/mcp");
  expect(txt).toContain("search_salvage_vehicles");
  expect(txt).toContain("find_nearby_junkyards");
  expect(txt).toContain("get_yard_inventory");
  expect(txt).toContain("decode_salvage_vin");
  expect(txt).toContain("https://junkyardindex.com/bounties");
  expect(txt).toContain("https://junkyardindex.com/guides/salvage-yard-arrival-alerts");
  expect(txt).toContain("https://junkyardindex.com/guides/how-to-search-junkyard-inventory");
  expect(txt).toContain("500,000+ donor vehicles across 400+ yards");
  expect(txt).not.toContain("497,000+");
  expect(txt).not.toContain("450+ yards");
  expect(txt).not.toContain("/compare/");
  expect(txt).not.toMatch(/\b(?:row52|car-part(?:\.com)?)\b/iu);
});
