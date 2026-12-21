import type { APIRoute } from "astro";
import { siteOrigin } from "../content/site-origin.ts";

const sitemaps = [
  "/sitemap.xml",
  "/junkyards/sitemap.xml",
  "/chains/sitemap.xml",
  "/cars/sitemap.xml",
  "/junkyards/sitemap-makes.xml",
];

const aiSearchBots = [
  "OAI-SearchBot",
  "ChatGPT-User",
  "Claude-SearchBot",
  "ClaudeBot",
  "PerplexityBot",
] as const;

const privateDisallows = [
  "Disallow: /api/",
  "Disallow: /auth/",
  "Disallow: /settings/",
  "Disallow: /saved-searches/",
  "Disallow: /admin/",
];

export function buildRobotsTxt(): string {
  const aiBlocks = aiSearchBots.flatMap((bot) => [
    `User-Agent: ${bot}`,
    "Allow: /",
    ...privateDisallows,
    "",
  ]);

  return [
    ...aiBlocks,
    "User-Agent: *",
    "Allow: /",
    ...privateDisallows,
    "",
    ...sitemaps.map((path) => `Sitemap: ${siteOrigin}${path}`),
    "",
  ].join("\n");
}

export const GET: APIRoute = () =>
  new Response(buildRobotsTxt(), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
