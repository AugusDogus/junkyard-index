import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readPublicDocument } from "./public-document.ts";

test("reads rendered HTML without mistaking embedded framework strings for markup", () => {
  const html = `<link rel="alternate Canonical" href="/cars?a=1&amp;b=2"><meta name="ROBOTS" content="noindex">
    <script type="application/ld+json">{"@type":"WebPage","items":[2,1]}</script>
    <script>self.data='<link rel="canonical" href="/wrong">'</script>`;

  expect(Effect.runSync(readPublicDocument("/fixture", html))).toEqual({
    canonicals: ["/cars?a=1&b=2"],
    directives: [["robots", "noindex"]],
    jsonld: [{ "@type": "WebPage", items: [2, 1] }],
    pageContent: undefined,
    yardVins: undefined,
    searchShell: undefined,
    pricing: undefined,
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

test("records the displayed make counts and destinations in board order", () => {
  const board =
    '<main><ul><li><a href="/cars/ford">Ford<span>1,201 vehicles</span></a></li></ul><section><h2>Rarely in the yards</h2><ul><li><a href="/cars/amc">AMC<span>3</span></a></li></ul></section></main>';

  const content = Effect.runSync(readPublicDocument("/cars", board)).pageContent;

  expect(content?.links).toEqual([
    ["Ford1,201 vehicles", "/cars/ford"],
    ["AMC3", "/cars/amc"],
  ]);
  expect(content?.blocks).toEqual([
    ["li", "Ford1,201 vehicles"],
    ["h2", "Rarely in the yards"],
    ["li", "AMC3"],
  ]);
});

test("records native chain region disclosure, destination and update date", () => {
  const body =
    '<main><time datetime="2026-11-30">Nov 30</time><details open><summary>Ohio 2 yards</summary><a href="/junkyards/ohio/north">North</a><a href="/junkyards/ohio/south">South</a></details></main>';

  const page = Effect.runSync(readPublicDocument("/chains/example", body)).pageContent;

  expect(page?.regions).toEqual([
    {
      label: "Ohio 2 yards",
      open: true,
      yards: ["/junkyards/ohio/north", "/junkyards/ohio/south"],
    },
  ]);
  expect(page?.updated).toEqual(["2026-11-30"]);
});

test("extracts yard VINs from visible rows in page order", () => {
  const page = Effect.runSync(
    readPublicDocument(
      "/junkyards/texas/fixture",
      '<main><span>VIN <span class="select-all">ABC</span></span><span>Stock <span class="select-all">DEF</span></span><span>VIN <span class="select-all">GHI</span></span></main>',
    ),
  );

  expect(page.yardVins).toEqual(["ABC", "GHI"]);
});
