import { attribute as attr, visibleText as text } from "../inventory-html.ts";

export function hasIisContinuation(raw: string) {
  for (const match of raw.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
    const attrs = match[2] ?? "";

    if (
      /paginat|page-link|page-numbers|load.?more/i.test(attr(attrs, "class") ?? "") ||
      /\b(?:next|prev|last)\b/i.test(attr(attrs, "rel") ?? "") ||
      /[?&](?:page|paged|p|offset|start)=\d+|\/page\/\d+(?:[/?#]|$)/i.test(
        attr(attrs, "href") ?? "",
      ) ||
      /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/i.test(text(match[3] ?? ""))
    )
      return true;
  }

  for (const [tag] of raw.matchAll(/<(?:div|nav|ul|li|button|input)\b[^>]*>/gi))
    if (
      /paginat|page-numbers|load.?more/i.test(attr(tag, "class") ?? "") ||
      ["data-next-page", "data-next-url", "data-next-cursor"].some((key) => attr(tag, key) !== null)
    )
      return true;

  for (const match of text(raw).matchAll(
    /\b(?:displaying|showing)\s+(\d+)(?:\s*-\s*(\d+))?\s+of\s+(\d+)/gi,
  ))
    if (Number(match[2] ?? match[1]) < Number(match[3])) return true;

  return false;
}
