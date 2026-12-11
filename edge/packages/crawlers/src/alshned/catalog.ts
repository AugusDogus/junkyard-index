import { Schema } from "effect";
import { attribute, elements, hasClass, visibleText } from "../inventory-html.ts";
import {
  Card,
  alshnedDonorHandle,
  alshnedListingPage,
  boundedInt,
  boundedText,
  document,
  canonical,
  owned,
  parseDocument,
  ALSHNED_MAX_BYTES,
} from "./native.ts";

const Page = Schema.Struct({
  url: boundedText(1000),
  page: boundedInt(1, 1000),
  lastPage: boundedInt(1, 1000),
  total: boundedInt(1, 24000),
  cards: Schema.Array(Card).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
  links: Schema.Array(Schema.Struct({ page: boundedInt(1, 1000), url: boundedText(1000) })).check(
    Schema.isMaxLength(30),
  ),
  next: Schema.NullOr(boundedText(1000)),
  bytes: boundedInt(1, ALSHNED_MAX_BYTES),
}).check(
  Schema.makeFilter(
    (p) =>
      !(
        alshnedListingPage(p.url) !== p.page ||
        p.lastPage !== Math.ceil(p.total / 24) ||
        p.page > p.lastPage ||
        p.cards.length !== Math.min(24, p.total - (p.page - 1) * 24) ||
        new Set(p.cards.map((c) => c.handle)).size !== p.cards.length ||
        p.links.some(
          (l) => alshnedListingPage(l.url) !== l.page || l.page > p.lastPage || l.page === p.page,
        ) ||
        (p.page === p.lastPage
          ? p.next !== null
          : p.next === null ||
            alshnedListingPage(p.next) !== p.page + 1 ||
            !p.links.some((l) => l.url === p.next))
      ),
  ),
);

export type Page = typeof Page.Type;

function parseCatalog(raw: string, url: string): Page {
  const html = document(raw),
    page = alshnedListingPage(url);

  if (!page || URL.parse(url)?.href !== url)
    throw new Error("Invalid Alshned literal listing destination");
  canonical(html, url);

  const counts = elements(html, "span", (t) =>
    ["ProductCount", "ProductCountDesktop"].includes(attribute(t, "id") ?? ""),
  );

  const match = /^(\d+) products?$/.exec(visibleText(counts[0]?.body ?? ""));

  if (counts.length !== 2 || new Set(counts.map((c) => visibleText(c.body))).size !== 1 || !match)
    throw new Error("Alshned native donor count missing or changed");
  const grids = elements(html, "ul", (t) => attribute(t, "id") === "product-grid");

  if (grids.length !== 1) throw new Error("Alshned complete donor grid missing or duplicated");
  const rows = elements(grids[0]?.body ?? "", "li");

  const cards = rows.map((row) => {
    if (!hasClass(row.tag, "grid__item")) throw new Error("Unknown Alshned donor row shape");

    const anchors = elements(row.body, "a"),
      headings = elements(row.body, "h3");

    const urls = anchors.map((a) => owned(attribute(a.tag, "href") ?? "")?.href ?? "");
    const titles = headings.map((h) => visibleText(h.body));
    const vendors = elements(row.body, "div", (t) => hasClass(t, "caption-with-letter-spacing"));

    if (
      anchors.length !== 2 ||
      new Set(urls).size !== 1 ||
      headings.length !== 2 ||
      new Set(titles).size !== 1 ||
      vendors.length !== 1 ||
      !titles[0]?.startsWith("Donor vehicle ")
    )
      throw new Error("Alshned donor card faces, title or vendor boundary changed");

    return Schema.decodeUnknownSync(Card)({
      handle: alshnedDonorHandle(urls[0] ?? ""),
      url: urls[0],
      title: titles[0],
      vendor: visibleText(vendors[0]?.body ?? ""),
    });
  });

  const navs = elements(html, "nav", (t) => hasClass(t, "pagination"));
  const nav = navs[0]?.body ?? "";
  const current = elements(nav, "span", (t) => attribute(t, "aria-current") === "page");

  if (
    Math.ceil(Number(match[1]) / 24) > 1
      ? navs.length !== 1 ||
        current.length !== 1 ||
        visibleText(current[0]?.body ?? "") !== String(page)
      : navs.length !== 0
  )
    throw new Error("Alshned pagination current page changed");
  const nexts: string[] = [];

  const links = elements(nav, "a").map((a) => {
    const href = attribute(a.tag, "href") ?? "",
      parsed = owned(href),
      n = alshnedListingPage(href);

    if (!parsed || !n) throw new Error("Alshned foreign or unknown pagination control");

    if (attribute(a.tag, "aria-label") === "Next page") nexts.push(parsed.href);

    return { page: n, url: parsed.href };
  });

  if (nexts.length > 1) throw new Error("Alshned continuation duplicated");

  return Schema.decodeUnknownSync(Page)({
    url,
    page,
    total: Number(match[1]),
    lastPage: Math.ceil(Number(match[1]) / 24),
    cards,
    links,
    next: nexts[0] ?? null,
    bytes: Buffer.byteLength(raw),
  });
}

export const readCollection = (raw: string, url: string) =>
  parseDocument(url, () => parseCatalog(raw, url));
