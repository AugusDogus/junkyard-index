import {
  decodeWpEntities,
  wpBalancedElements,
  wpHasClass,
  wpHtmlAttribute,
  wpText,
} from "./wp-html.ts";

export type WooCardSummary = {
  readonly id: string;
  readonly url: string;
  readonly titles: readonly string[];
  readonly imageClaims: readonly { readonly boundary: string; readonly value: string }[];
};

export interface WooCatalogPage {
  readonly page: number;
  readonly lastPage: number;
  readonly total: number;
  readonly posts: readonly WooCardSummary[];
  readonly nextUrl: string | null;
}

export function parseWooCatalogPage(
  cleanHtml: string,
  opts: {
    readonly label: string;
    readonly page: number;
    readonly pageSize: number;
    readonly maxPages: number;
    readonly requiredCardClass: string;
    readonly parseCatalogPage: (href: string) => number | null;
    readonly isProductUrl: (href: string) => boolean;
  },
): WooCatalogPage {
  const lists = wpBalancedElements(cleanHtml, "ul", (tag) => wpHasClass(tag, "products"), {
    disallowNestedMatch: true,
  });

  const counts = wpBalancedElements(
    cleanHtml,
    "p",
    (tag) => wpHasClass(tag, "woocommerce-result-count"),
    { disallowNestedMatch: true },
  );

  const navs = wpBalancedElements(
    cleanHtml,
    "nav",
    (tag) => wpHasClass(tag, "woocommerce-pagination"),
    { disallowNestedMatch: true },
  );

  if (lists.length !== 1 || counts.length !== 1 || navs.length !== 1) {
    throw new Error(`${opts.label} WooCommerce catalog products, count, or pagination missing.`);
  }

  const range = /^Showing\s+(\d+)[\u2013-](\d+)\s+of\s+(\d+)\s+results\b/u.exec(
    wpText(counts[0]?.body ?? ""),
  );

  if (range === null) {
    throw new Error(`${opts.label} WooCommerce result range format changed.`);
  }

  const first = Number(range[1]);
  const last = Number(range[2]);
  const total = Number(range[3]);
  const lastPage = Math.ceil(total / opts.pageSize);

  if (
    total < 1 ||
    lastPage > opts.maxPages ||
    opts.page > lastPage ||
    first !== (opts.page - 1) * opts.pageSize + 1 ||
    last !== Math.min(opts.page * opts.pageSize, total)
  ) {
    throw new Error(`${opts.label} WooCommerce result range does not reconcile.`);
  }

  const cards = wpBalancedElements(
    lists[0]?.body ?? "",
    "li",
    (tag) => wpHasClass(tag, "product"),
    {
      disallowNestedMatch: true,
    },
  );

  if (cards.length !== last - first + 1) {
    throw new Error(
      `${opts.label} page ${opts.page} card count ${cards.length} != expected ${last - first + 1}.`,
    );
  }

  const seenUrls = new Set<string>();

  const posts = cards.map((node, index): WooCardSummary => {
    if (!wpHasClass(node.tag, opts.requiredCardClass)) {
      throw new Error(
        `${opts.label} catalog card left required category ${opts.requiredCardClass}.`,
      );
    }

    const hrefs = wpBalancedElements(node.body, "a").map((anchor) =>
      decodeWpEntities(wpHtmlAttribute(anchor.tag, "href") ?? ""),
    );

    const uniqueHrefs = [...new Set(hrefs)];
    const destination = uniqueHrefs[0];

    if (
      uniqueHrefs.length !== 1 ||
      destination === undefined ||
      !opts.isProductUrl(destination) ||
      seenUrls.has(destination)
    ) {
      throw new Error(`${opts.label} card destination missing, conflicting, or duplicated.`);
    }

    seenUrls.add(destination);

    const cardId = `page${String(opts.page).padStart(2, "0")}-card${String(index + 1).padStart(2, "0")}`;

    const titles = wpBalancedElements(node.body, "h2", (tag) =>
      wpHasClass(tag, "woocommerce-loop-product__title"),
    ).map((h2) => wpText(h2.body));

    const imageClaims: { readonly boundary: string; readonly value: string }[] = [];

    for (const [imgTag] of node.body.matchAll(/<img\b[^>]*>/giu)) {
      for (const attrName of ["alt", "title"] as const) {
        const val = wpHtmlAttribute(imgTag, attrName);

        if (val !== null && val.length > 0) {
          imageClaims.push({
            boundary: `${cardId}:image-${attrName}`,
            value: decodeWpEntities(val, { nbspChar: "\u00a0" }),
          });
        }
      }
    }

    return { id: cardId, url: destination, titles, imageClaims };
  });

  const navBody = navs[0]?.body ?? "";

  const current = wpBalancedElements(
    navBody,
    "span",
    (tag) => wpHtmlAttribute(tag, "aria-current") === "page",
  );

  if (current.length !== 1 || wpText(current[0]?.body ?? "") !== String(opts.page)) {
    throw new Error(`${opts.label} WooCommerce pagination ignored requested page ${opts.page}.`);
  }

  const links = wpBalancedElements(navBody, "a").map((anchor) => ({
    text: wpText(anchor.body),
    href: decodeWpEntities(wpHtmlAttribute(anchor.tag, "href") ?? ""),
  }));

  let nextUrl: string | null = null;
  let nextCount = 0;
  let prevCount = 0;
  let hasLastPageLink = false;

  for (const link of links) {
    const num = opts.parseCatalogPage(link.href);

    if (num === null || num > lastPage) {
      throw new Error(`${opts.label} pagination contains unbound continuation ${link.href}.`);
    }

    if (/^\d+$/u.test(link.text)) {
      if (num !== Number(link.text)) {
        throw new Error(`${opts.label} numbered pagination link mismatch.`);
      }
    } else if (link.text === "\u2192") {
      if (num !== opts.page + 1) throw new Error(`${opts.label} next link mismatch.`);
      nextCount += 1;
      nextUrl = link.href;
    } else if (link.text === "\u2190") {
      if (num !== opts.page - 1) throw new Error(`${opts.label} prev link mismatch.`);
      prevCount += 1;
    } else {
      throw new Error(`${opts.label} unexpected pagination link "${link.text}".`);
    }

    if (num === lastPage) hasLastPageLink = true;
  }

  if (
    nextCount !== Number(opts.page < lastPage) ||
    prevCount !== Number(opts.page > 1) ||
    (opts.page < lastPage && !hasLastPageLink)
  ) {
    throw new Error(`${opts.label} pagination lacks complete next/terminal directory proof.`);
  }

  return { page: opts.page, lastPage, total, posts, nextUrl };
}

export function extractCanonicalLinks(
  cleanHtml: string,
  nbspChar = "\u00a0",
): readonly { readonly boundary: "canonical" | "og:url"; readonly value: string }[] {
  const out: { readonly boundary: "canonical" | "og:url"; readonly value: string }[] = [];

  for (const [tag] of cleanHtml.matchAll(/<link\b[^>]*>/giu)) {
    const rel = wpHtmlAttribute(tag, "rel") ?? "";

    if (rel.split(/\s+/u).includes("canonical")) {
      out.push({
        boundary: "canonical",
        value: decodeWpEntities(wpHtmlAttribute(tag, "href") ?? "", { nbspChar }),
      });
    }
  }

  for (const [tag] of cleanHtml.matchAll(/<meta\b[^>]*>/giu)) {
    if (wpHtmlAttribute(tag, "property") === "og:url") {
      out.push({
        boundary: "og:url",
        value: decodeWpEntities(wpHtmlAttribute(tag, "content") ?? "", { nbspChar }),
      });
    }
  }

  return out;
}

export function extractDirectText(html: string, nbspChar = "\u00a0"): string {
  let depth = 0;
  let end = 0;
  let value = "";

  for (const match of html.matchAll(/<\/?([a-z][\w:-]*)\b[^>]*>/giu)) {
    const index = match.index ?? 0;

    if (depth === 0) value += html.slice(end, index);
    const closing = match[0].startsWith("</");

    if (closing) depth -= 1;
    else if (
      !/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/iu.test(
        match[1] ?? "",
      ) &&
      !/\/\s*>$/u.test(match[0])
    ) {
      depth += 1;
    }

    if (depth < 0) throw new Error("Malformed WooCommerce breadcrumb child.");
    end = index + match[0].length;
  }

  if (depth !== 0) throw new Error("Incomplete WooCommerce breadcrumb child.");

  return decodeWpEntities(value + html.slice(end), { nbspChar });
}
