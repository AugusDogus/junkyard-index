/** Strict structural primitives for complete, server-rendered inventory tables.
 * These intentionally reject malformed markup rather than repairing a partial catalog.
 */
export function stripInventoryRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

  if (/<!--|<(?:script|style)\b/i.test(clean))
    throw new Error("Unclosed inventory comment or raw-text element");

  return clean;
}

/** Exact attribute names, including boolean attributes. Values remain encoded. */
export function inventoryHtmlAttribute(tag: string, name: string): string | null {
  const attributes = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g),
  ].filter((match) => match[1]?.toLowerCase() === name);

  if (attributes.length > 1) throw new Error(`Duplicate inventory HTML attribute ${name}`);
  const match = attributes[0];

  return match ? (match[2] ?? match[3] ?? match[4] ?? "") : null;
}

export function visibleText(raw: string): string {
  const named = new Map([
    ["amp", "&"],
    ["nbsp", " "],
    ["quot", '"'],
    ["apos", "'"],
    ["lt", "<"],
    ["gt", ">"],
  ]);

  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|amp|nbsp|quot|apos|lt|gt);/gi, (literal: string, key: string) => {
      if (!key.startsWith("#")) return named.get(key.toLowerCase()) ?? literal;

      const point = Number.parseInt(
        key.slice(/^#x/i.test(key) ? 2 : 1),
        /^#x/i.test(key) ? 16 : 10,
      );

      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point)
        : literal;
    })
    .replace(/\s+/g, " ")
    .trim();
}

export const attribute = (tag: string, key: string) => {
  const value = inventoryHtmlAttribute(tag, key);

  return value === null ? null : visibleText(value);
};

export const hasClass = (tag: string, name: string) =>
  (attribute(tag, "class") ?? "").split(/\s+/).includes(name);

/** Balanced native elements. Never repair partial HTML into a complete catalog. */
export function elements(
  raw: string,
  name: string,
  selected: (tag: string) => boolean = () => true,
) {
  const blocks: { tag: string; body: string }[] = [];
  let opening: { tag: string; end: number } | null = null;
  let depth = 0;

  for (const match of raw.matchAll(new RegExp(`<\\/?${name}\\b[^>]*>`, "gi"))) {
    const tag = match[0];

    if (opening === null) {
      if (!tag.startsWith("</") && selected(tag)) {
        opening = { tag, end: match.index + tag.length };
        depth = 1;
      }
    } else if (tag.startsWith("</")) {
      if (--depth === 0) {
        blocks.push({
          tag: opening.tag,
          body: raw.slice(opening.end, match.index),
        });
        opening = null;
      }
    } else depth++;
  }

  if (opening !== null) throw new Error("Unclosed native " + name + " region");

  return blocks;
}

export function singleRegion(raw: string, selected: (tag: string) => boolean): string {
  const blocks = elements(raw, "div", selected);
  const region = blocks[0];

  if (!region || blocks.length !== 1)
    throw new Error("Expected one complete native inventory region");

  return region.body;
}

export function inventoryTableSections(table: string) {
  if (/<table\b/i.test(table)) throw new Error("Nested inventory table");
  const outside = table.replace(/<(thead|tbody)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

  if (/<\/?(?:tr|td|th)\b/i.test(outside))
    throw new Error("Inventory cells outside the header/body contract");

  const section = (name: "thead" | "tbody") => {
    const matches = [
      ...table.matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "gi")),
    ];

    const content = matches[0]?.[1];

    if (
      matches.length !== 1 ||
      content === undefined ||
      [...table.matchAll(new RegExp(`<\\/?${name}\\b`, "gi"))].length !== 2
    )
      throw new Error(`Expected one complete inventory ${name}`);

    return content;
  };

  return { head: section("thead"), body: section("tbody") };
}
