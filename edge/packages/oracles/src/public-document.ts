import { DOMParser, onErrorStopParsing } from "@xmldom/xmldom";
import { load } from "cheerio";
import { Effect, Schema } from "effect";
import { readPricingDocument } from "./pricing-document.ts";
import { readSearchShell } from "./search-shell.ts";
import { CaptureFailed } from "./private-capture.ts";

const SitemapEntry = Schema.Struct({
  loc: Schema.URLFromString,
  lastmod: Schema.optional(Schema.NonEmptyString),
  changefreq: Schema.optional(Schema.NonEmptyString),
  priority: Schema.optional(Schema.NonEmptyString),
});

const namespace = "http://www.sitemaps.org/schemas/sitemap/0.9";

const failure = (path: string, reason: string) =>
  new CaptureFailed({ message: `${path}: ${reason}` });

const parseSitemap = Effect.fnUntraced(function* (path: string, body: string) {
  const doc = yield* Effect.try({
    try: () =>
      new DOMParser({ onError: onErrorStopParsing }).parseFromString(body, "application/xml"),
    catch: () => failure(path, "Malformed sitemap XML."),
  });

  const root = doc.documentElement;

  if (doc.doctype || root?.localName !== "urlset" || root.namespaceURI !== namespace)
    return yield* failure(path, "Expected a sitemap urlset.");

  const entries = new Map<string, Record<string, string>>();

  for (const row of Array.from(root.children)) {
    if (row.localName !== "url" || row.namespaceURI !== namespace)
      return yield* failure(path, "Unexpected sitemap entry.");
    const fields: [string, string][] = [];

    for (const field of Array.from(row.children)) {
      if (field.namespaceURI !== namespace || field.children.length || !field.localName)
        return yield* failure(path, "Unexpected nested sitemap field.");
      fields.push([field.localName, field.textContent?.trim() ?? ""]);
    }

    const values = Object.fromEntries(fields);

    const entry = yield* Schema.decodeUnknownEffect(SitemapEntry)(values, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure(path, "Missing or invalid sitemap fields.")));

    if (Object.keys(values).length !== fields.length || entries.has(entry.loc.href))
      return yield* failure(path, "Duplicate sitemap URL or field.");
    entries.set(entry.loc.href, values);
  }

  return entries;
});

function readPageContent(html: ReturnType<typeof load>, model: boolean) {
  const text = (value: string) => value.replace(/\s+/gu, " ").trim();

  return {
    title: html("title").text(),
    description: html('meta[name="description"]').attr("content") ?? null,
    ...(model && {
      photos: html("main img")
        .toArray()
        .map((node) => ["src", "width", "height", "alt"].map((key) => html(node).attr(key))),
    }),
    blocks: html("main :is(h1, h2, h3, p, li)")
      .toArray()
      .map((node) => [node.name, text(html(node).text())]),
    regions: html("main details")
      .toArray()
      .map((node) => ({
        label: text(html(node).children("summary").text()),
        open: html(node).attr("open") !== undefined,
        yards: html(node)
          .find("a")
          .toArray()
          .map((link) => html(link).attr("href")),
      })),
    nofollow: html('main a[rel~="nofollow"]')
      .toArray()
      .map((node) => html(node).attr("href")),
    updated: html("main time")
      .toArray()
      .map((node) => html(node).attr("datetime")),
    links: html("main a, footer a, nav[aria-label=Main] a")
      .toArray()
      .map((node) => [text(html(node).text()), html(node).attr("href") ?? null]),
  };
}

export const readPublicDocument = Effect.fnUntraced(function* (
  path: string,
  body: string,
  status = 200,
) {
  if (path === "/robots.txt") return { robots: body.replaceAll("\r\n", "\n") };

  if (path.endsWith(".xml") && status === 200) return { sitemap: yield* parseSitemap(path, body) };
  const html = load(body);

  const canonicals = html("link[rel]")
    .toArray()
    .filter((link) => html(link).attr("rel")?.toLowerCase().split(/\s+/u).includes("canonical"))
    .map((link) => html(link).attr("href") ?? null);

  const directives = html("meta[name]")
    .toArray()
    .filter((meta) => /^(robots|googlebot|bingbot|gptbot)$/iu.test(html(meta).attr("name") ?? ""))
    .map((meta) => [html(meta).attr("name")?.toLowerCase(), html(meta).attr("content") ?? null]);

  const scripts = html("script[type]")
    .toArray()
    .filter((script) => html(script).attr("type")?.trim().toLowerCase() === "application/ld+json");

  const jsonld = yield* Effect.forEach(scripts, (script) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(html(script).text()).pipe(
      Effect.mapError(() => failure(path, "Invalid JSON-LD script.")),
    ),
  );

  const directory = /^\/(?:chains|junkyards)(?:\/[a-z0-9-]+)?$/u.test(path);

  const carInventory = /^\/cars\/[^/]+(?:\/[^/]+)?$/u.test(path);

  const pageContent =
    carInventory ||
    directory ||
    path === "/cars" ||
    path === "/privacy" ||
    path === "/terms" ||
    status === 404
      ? readPageContent(html, /^\/cars\/[^/]+\/[^/]+$/u.test(path))
      : undefined;

  const yardVins = /^\/junkyards\/[^/]+\/[^/]+/u.test(path)
    ? html("main .select-all")
        .toArray()
        .flatMap((node) => {
          const label = html(node).parent().text().trim();

          return label.startsWith("VIN ") ? [html(node).text().trim()] : [];
        })
    : undefined;

  const searchShell =
    path.split("?")[0] === "/search" && status === 200 ? readSearchShell(html) : undefined;

  const pricing = path === "/pricing" && status === 200 ? readPricingDocument(html) : undefined;

  return { canonicals, directives, jsonld, pageContent, yardVins, searchShell, pricing };
});
