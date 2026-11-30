import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readPublicDocument } from "./public-document.ts";

test("reads rendered HTML without mistaking embedded framework strings for markup", () => {
  const html = `<link rel="alternate Canonical" href="/cars?a=1&amp;b=2"><meta name="ROBOTS" content="noindex">
    <script type="application/ld+json">{"@type":"WebPage","items":[2,1]}</script>
    <script>self.data='<link rel="canonical" href="/wrong">'</script>`;

  expect(Effect.runSync(readPublicDocument("/cars", html))).toEqual({
    canonicals: ["/cars?a=1&b=2"],
    directives: [["robots", "noindex"]],
    jsonld: [{ "@type": "WebPage", items: [2, 1] }],
    legalContent: undefined,
  });
  expect(
    Effect.runSync(
      Effect.flip(readPublicDocument("/cars", '<script type="application/ld+json">{</script>')),
    ).message,
  ).toContain("JSON-LD");
});

test("reads sitemap URL metadata and rejects incomplete or duplicate entries", () => {
  const xml = (row: string) =>
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${row}</urlset>`;

  const row = "<url><loc>https://example.com/cars</loc><lastmod>2026-11-30</lastmod></url>";
  const path = "/sitemap.xml";
  expect(
    Effect.runSync(readPublicDocument(path, xml(row))).sitemap?.get("https://example.com/cars"),
  ).toEqual({ loc: "https://example.com/cars", lastmod: "2026-11-30" });

  for (const bad of [
    xml(row + row),
    xml("<url/>"),
    xml(row).slice(0, -3),
    xml("<url><loc>bad</loc></url>"),
  ]) {
    expect(Effect.runSync(Effect.flip(readPublicDocument(path, bad))).message).toContain(path);
  }
});
