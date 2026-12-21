import type { APIRoute } from "astro";
import { GUIDE_ARTICLES } from "../content/guides.ts";
import { siteOrigin } from "../content/site-origin.ts";

const pages = [
  { path: "", frequency: "weekly", priority: 1 },
  { path: "/search", frequency: "daily", priority: 0.9 },
  { path: "/junkyards", frequency: "daily", priority: 0.9 },
  { path: "/map", frequency: "daily", priority: 0.7 },
  { path: "/cars", frequency: "daily", priority: 0.8 },
  { path: "/chains", frequency: "daily", priority: 0.8 },
  { path: "/guides", frequency: "weekly", priority: 0.8 },
  ...GUIDE_ARTICLES.map((article) => ({
    path: article.path,
    frequency: "monthly",
    priority: 0.8,
  })),
  { path: "/pricing", frequency: "weekly", priority: 0.8 },
  { path: "/pro", frequency: "weekly", priority: 0.7 },
  { path: "/bounties", frequency: "daily", priority: 0.8 },
  { path: "/privacy", frequency: "monthly", priority: 0.3 },
  { path: "/terms", frequency: "monthly", priority: 0.3 },
  { path: "/contact", frequency: "monthly", priority: 0.3 },
];

export const GET: APIRoute = () => {
  const entries = pages.map(
    ({ path, frequency, priority }) =>
      `<url>\n<loc>${siteOrigin}${path}</loc>\n<changefreq>${frequency}</changefreq>\n<priority>${priority}</priority>\n</url>`,
  );

  return new Response(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...entries,
      "</urlset>",
      "",
    ].join("\n"),
  );
};
