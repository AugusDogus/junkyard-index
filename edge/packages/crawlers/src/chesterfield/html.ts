import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";

function decode(raw: string): string {
  const named = new Map(
    Object.entries({
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
      nbsp: " ",
    }),
  );

  return raw.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, key: string) => {
    if (!key.startsWith("#")) {
      const value = named.get(key.toLowerCase());

      if (value === undefined) throw new Error("Unsupported Chesterfield entity " + entity);

      return value;
    }

    const hex = /^#x/i.test(key);
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

    if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
      throw new Error("Invalid Chesterfield character reference");

    return String.fromCodePoint(point);
  });
}

export const text = (raw: string) =>
  decode(raw.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

export const attr = (tag: string, name: string) => {
  const value = inventoryHtmlAttribute(tag, name);

  return value === null ? null : decode(value);
};

export function document(raw: string): string {
  if (Buffer.byteLength(raw) > 8_000_000 || !/<\/html\s*>\s*$/i.test(raw))
    throw new Error("Chesterfield HTML is oversized or truncated");

  return stripInventoryRawText(raw);
}
