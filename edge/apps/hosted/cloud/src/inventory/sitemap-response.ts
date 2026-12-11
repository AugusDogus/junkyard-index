import type { DirectoryEntry } from "@junkyard-index/inventory/directory-catalog";
import { HttpServerResponse } from "effect/http";

// Both readers validate path segments before formatting them as XML text.
export const sitemapXml = (entries: readonly DirectoryEntry[]) => {
  const urls = entries.map(({ path, modified }) => {
    const date =
      modified === null ? "" : `<lastmod>${new Date(modified).toISOString()}</lastmod>\n`;

    return `<url>\n<loc>https://junkyardindex.com${path}</loc>\n${date}</url>\n`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("")}</urlset>\n`;
};

export const sitemapResponse = (entries: readonly DirectoryEntry[]) =>
  HttpServerResponse.text(sitemapXml(entries), {
    contentType: "application/xml",
    headers: { "cache-control": "private, no-store" },
  });
