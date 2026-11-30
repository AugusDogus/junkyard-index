import { Effect, Schema } from "effect";
import { inventoryHtmlAttribute } from "../inventory-html.ts";
import { BIGTRUCKPAGE_ORIGIN, BIGTRUCKPAGE_SELLER_PATH, BIGTRUCKPAGE_YARD } from "./yard.ts";

class InvalidBigTruckDocument extends Schema.TaggedError<InvalidBigTruckDocument>()(
  "InvalidBigTruckDocument",
  { url: Schema.String, message: Schema.String },
) {}

export function readNative<A>(url: string, parse: () => A) {
  return Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidBigTruckDocument({
        url,
        message:
          cause instanceof Error
            ? cause.message
            : "The native truck inventory could not be decoded.",
      }),
  });
}

const entities = new Map([
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["lt", "<"],
  ["gt", ">"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["rsquo", "'"],
  ["lsquo", "'"],
  ["rdquo", '"'],
  ["ldquo", '"'],
]);

export function text(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->|<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, key: string) => {
      if (!key.startsWith("#")) {
        const decoded = entities.get(key.toLowerCase());

        if (decoded === undefined) throw new Error("Unsupported BigTruckPage entity " + entity);

        return decoded;
      }

      const hex = /^#x/i.test(key);
      const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

      if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
        throw new Error("Invalid BigTruckPage character reference");

      return String.fromCodePoint(point);
    })
    .replace(/\s+/g, " ")
    .trim();
}

export function href(tag: string): string | null {
  const raw = inventoryHtmlAttribute(tag, "href");

  if (raw === null) return null;
  const decoded = text(raw);

  // Accept literal root-relative native routes only, never repair external URLs.
  return decoded.startsWith("/") && !decoded.startsWith("//")
    ? BIGTRUCKPAGE_ORIGIN + decoded
    : decoded;
}

export const anchors = (raw: string) => [...raw.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)];

export function sellerLinks(raw: string): number {
  return anchors(raw).filter(
    (match) =>
      href(match[1] ?? "") === BIGTRUCKPAGE_ORIGIN + BIGTRUCKPAGE_SELLER_PATH &&
      text(match[2] ?? "") === BIGTRUCKPAGE_YARD.name,
  ).length;
}
