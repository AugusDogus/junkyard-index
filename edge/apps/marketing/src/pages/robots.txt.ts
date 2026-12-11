import type { APIRoute } from "astro";
import { siteOrigin } from "../content/site-origin.ts";

const sitemaps = [
  "/sitemap.xml",
  "/junkyards/sitemap.xml",
  "/chains/sitemap.xml",
  "/cars/sitemap.xml",
  "/junkyards/sitemap-makes.xml",
];

export const GET: APIRoute = () =>
  new Response(
    [
      "User-Agent: *",
      "Allow: /",
      "Disallow: /api/",
      "",
      ...sitemaps.map((path) => `Sitemap: ${siteOrigin}${path}`),
      "",
    ].join("\n"),
  );
