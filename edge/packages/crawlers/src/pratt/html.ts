import {
  attribute as prattAttribute,
  stripInventoryRawText,
  visibleText as prattText,
} from "../inventory-html.ts";

export {
  attribute as prattAttribute,
  elements as prattElements,
  hasClass as prattClass,
  singleRegion as prattRegion,
  visibleText as prattText,
} from "../inventory-html.ts";

export const PRATT_ORIGIN = "https://prattsautosalvage.com";
export const PRATT_MAKES = PRATT_ORIGIN + "/parts/makes/";
export const PRATT_ARRIVALS = PRATT_ORIGIN + "/latest-arrivals/";
export const PRATT_IMAGE_PREFIX = "https://da8h1v3w8q6n5.cloudfront.net/ar18/images/";

export function prattDocument(raw: string): string {
  const html = stripInventoryRawText(raw);

  if (
    Buffer.byteLength(raw) > 2 * 1024 * 1024 ||
    [/<html\b/gi, /<body\b/gi, /<\/body\s*>/gi, /<\/html\s*>/gi].some(
      (pattern) => [...html.matchAll(pattern)].length !== 1,
    ) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html)
  )
    throw new Error("Native response is oversized or truncated");
  const suppliers = [...raw.matchAll(/\bvar\s+urgid\s*=\s*(['"])(.*?)\1\s*;/g)];

  if (!suppliers.length || suppliers.some((match) => match[2] !== "AR18"))
    throw new Error("Native AR18 supplier is missing or conflicting");

  return html;
}

export function prattOwnedUrl(raw: string, base = PRATT_ORIGIN): URL | null {
  const url = URL.parse(raw, base);

  return url && url.origin === PRATT_ORIGIN && !url.username && !url.password && !url.hash
    ? url
    : null;
}

export function prattBrowsePath(raw: string, depth: 1 | 2): string | null {
  const url = prattOwnedUrl(raw);

  return url &&
    !url.search &&
    /^\/parts\/[^/]+(?:\/[^/]+)?\/?$/.test(url.pathname) &&
    url.pathname.split("/").filter(Boolean).length === depth + 1 &&
    url.pathname.replace(/\/$/, "") !== "/parts/makes"
    ? url.pathname
    : null;
}

/** Only the provider's published literal delimiter, never an alias lookup. */
export const prattRouteLabel = (value: string) =>
  value
    .replace(/_/g, " ")
    .replace(/\+/g, ",")
    .replace(/\./g, "/")
    .replace(/~/g, "-")
    .replace(/and_/g, "&");

export function prattContinuation(raw: string) {
  const controls: string[] = [];

  for (const match of raw.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
    const attrs = match[2] ?? "";

    if (
      /paginat|page-link|page-numbers|load.?more/i.test(prattAttribute(attrs, "class") ?? "") ||
      /\b(?:next|prev|last)\b/i.test(prattAttribute(attrs, "rel") ?? "") ||
      /[?&](?:page|paged|p|offset|start)=\d+|\/page\/\d+(?:[/?#]|$)/i.test(
        prattAttribute(attrs, "href") ?? "",
      ) ||
      /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/i.test(prattText(match[3] ?? ""))
    )
      controls.push(match[0]);
  }

  for (const [tag] of raw.matchAll(/<(?:div|nav|ul|li|button|input)\b[^>]*>/gi))
    if (
      /paginat|page-numbers|load.?more/i.test(prattAttribute(tag, "class") ?? "") ||
      ["data-next-page", "data-next-url", "data-next-cursor"].some(
        (key) => prattAttribute(tag, key) !== null,
      )
    )
      controls.push(tag);

  for (const match of prattText(raw).matchAll(
    /\b(?:displaying|showing)\s+(\d+)(?:\s*-\s*(\d+))?\s+of\s+(\d+)/gi,
  ))
    if (Number(match[2] ?? match[1]) < Number(match[3])) controls.push(match[0]);

  return controls;
}
