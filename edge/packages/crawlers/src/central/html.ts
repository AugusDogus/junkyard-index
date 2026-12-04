import {
  attribute,
  inventoryHtmlAttribute,
  stripInventoryRawText,
  visibleText as centralText,
} from "../inventory-html.ts";
import { CENTRAL_ORIGIN } from "./paths.ts";

export const centralClass = (tag: string, name: string) =>
  (inventoryHtmlAttribute(tag, "class") ?? "").split(/\s+/).includes(name);

export function centralDivs(html: string, name: string) {
  const blocks: { tag: string; body: string }[] = [];
  let opening: { end: number; tag: string } | null = null;
  let depth = 0;

  for (const match of html.matchAll(/<\/?div\b[^>]*>/gi)) {
    const tag = match[0];

    if (opening === null) {
      if (!/^<\//.test(tag) && centralClass(tag, name)) {
        opening = { end: match.index + tag.length, tag };
        depth = 1;
      }
    } else if (/^<\//.test(tag)) {
      if (--depth === 0) {
        blocks.push({
          tag: opening.tag,
          body: html.slice(opening.end, match.index),
        });
        opening = null;
      }
    } else {
      if (centralClass(tag, name)) throw new Error("Nested Central " + name);
      depth++;
    }
  }

  if (opening !== null) throw new Error("Unclosed Central " + name);

  return blocks;
}

function centralDocument(raw: string): string {
  const html = stripInventoryRawText(raw);

  if (!/<\/html\s*>\s*$/i.test(html)) throw new Error("Central document is truncated");

  const phone = [...html.matchAll(/<a\b[^>]*>/gi)].some(([tag]) =>
    ["9738273696", "9738276457"].includes(
      inventoryHtmlAttribute(tag, "href")?.replace(/[^\d]/g, "") ?? "",
    ),
  );

  if (!phone || !/Central Auto Liquidators/i.test(centralText(html)))
    throw new Error("Central native owner or contact identity changed");

  return html;
}

function terminal(html: string) {
  for (const match of html.matchAll(/<(?:a|button|div|nav|ul|li)\b[^>]*>/gi)) {
    const tag = match[0];

    if (
      /paginat|page-numbers|page-link|load.?more/i.test(attribute(tag, "class") ?? "") ||
      /^(?:next|prev)$/i.test(attribute(tag, "rel") ?? "") ||
      ["data-page", "data-next", "data-cursor"].some(
        (name) => inventoryHtmlAttribute(tag, name) !== null,
      )
    )
      throw new Error(
        "Central native pagination changed; inspect the finite published graph before resuming",
      );
    const href = attribute(tag, "href");

    if (!href) continue;
    const url = URL.parse(href, CENTRAL_ORIGIN);

    if (
      url?.origin === CENTRAL_ORIGIN &&
      (/\/page\/\d+(?:\/|$)/i.test(url.pathname) ||
        [...url.searchParams.keys()].some((key) => /^(?:page|paged|offset|cursor)$/i.test(key)))
    )
      throw new Error("Central native numeric continuation is not classified");
  }

  for (const match of html.matchAll(/(<(?:a|button)\b[^>]*>)([\s\S]*?)<\/(?:a|button)>/gi)) {
    const tag = match[1] ?? "";

    if (
      centralClass(tag, "aps-gallery-carousel-control") &&
      attribute(tag, "data-bs-target") === "#apsPartsGalleryCarousel"
    )
      continue;
    const url = URL.parse(attribute(tag, "href") ?? "", CENTRAL_ORIGIN);

    if (
      /^\d+$/.test(centralText(match[2] ?? "")) &&
      url?.origin === CENTRAL_ORIGIN &&
      url.pathname.startsWith("/used-parts/") &&
      (url.search || url.hash)
    )
      throw new Error("Central numeric browse continuation is not classified");

    if (
      /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/i.test(
        centralText(match[2] ?? ""),
      )
    )
      throw new Error("Central native continuation is not classified");
  }
}

export function inventory(raw: string) {
  if (Buffer.byteLength(raw) > 2 * 1024 * 1024) throw new Error("Central document is oversized");

  const suppliers = [...raw.matchAll(/\bvar\s+urgid\s*=\s*(['"])(.*?)\1\s*;/g)];

  if (!suppliers.length || suppliers.some((match) => match[2] !== "DD15"))
    throw new Error("Central native DD15 supplier declaration is missing or changed");
  const html = centralDocument(raw);
  terminal(html);

  if (centralDivs(html, "card-price").length)
    throw new Error("Central publishes an unclassified legacy donor surface");

  return html;
}

export function oneText(html: string, tagName: string, name: string): string {
  const matches = [
    ...html.matchAll(new RegExp(`(<${tagName}\\b[^>]*>)([\\s\\S]*?)<\\/${tagName}\\s*>`, "gi")),
  ].filter((match) => centralClass(match[1] ?? "", name));

  if (matches.length > 1) throw new Error("Repeated Central required field " + name);

  return centralText(matches[0]?.[2] ?? "");
}
