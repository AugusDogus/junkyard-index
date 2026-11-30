import { Schema } from "effect";
import { attribute, elements, hasClass, singleRegion, visibleText } from "../inventory-html.ts";
import {
  Card,
  boundedText,
  boundedInt,
  ALSHNED_MAX_BYTES,
  owned,
  canonical,
  document,
  parseDocument,
} from "./native.ts";

const Donor = Schema.Struct({
  card: Card,
  title: boundedText(300),
  heading: boundedText(300),
  brand: boundedText(100),
  vin: boundedText(100),
  jsonVin: boundedText(100),
  vinClaims: Schema.Array(boundedText(100)).check(Schema.isMaxLength(20)),
  stock: Schema.NullOr(boundedText(100)),
  active: Schema.Boolean,
  imageUrl: Schema.NullOr(boundedText(3000)),
  fields: Schema.Record(boundedText(100), boundedText(1000)),
  bytes: boundedInt(1, ALSHNED_MAX_BYTES),
});

export type Donor = typeof Donor.Type;

const Product = Schema.Struct({
  "@type": Schema.Literal("Product"),
  name: boundedText(300),
  url: boundedText(1000),
  description: boundedText(100000),
  brand: Schema.Struct({ name: boundedText(100) }),
  image: Schema.optional(Schema.Array(boundedText(3000)).check(Schema.isMaxLength(100))),
  offers: Schema.Array(
    Schema.Struct({
      availability: Schema.String,
      url: Schema.String,
      sku: Schema.optional(boundedText(100)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});

const vinClaims = (raw: string) =>
  [...raw.matchAll(/^VIN\s*#?\s*:?\s*(\S+)$/gim)].map((m) => m[1] ?? "");

function alshnedImage(raw: string | null): string | null {
  const image = raw ? owned(raw) : null;

  return image &&
    /^\/cdn\/shop\/(?:files|products)\/[a-z0-9_.%-]+\.(?:jpe?g|png|webp)$/i.test(image.pathname) &&
    /^\?v=\d+$/.test(image.search)
    ? image.href
    : null;
}

function parseDonor(raw: string, card: Card): Donor {
  Schema.decodeUnknownSync(Card)(card);
  const html = document(raw);
  canonical(html, card.url);
  const products: (typeof Product.Type)[] = [];

  for (const s of elements(raw, "script", (t) => attribute(t, "type") === "application/ld+json")) {
    const value: unknown = JSON.parse(s.body);

    if (Schema.is(Schema.Struct({ "@type": Schema.Literal("Product") }))(value))
      products.push(Schema.decodeUnknownSync(Product)(value));
  }

  const product = products[0];

  if (products.length !== 1 || !product || product.url !== card.url)
    throw new Error("Alshned primary Product identity/destination changed");
  const region = singleRegion(html, (t) => hasClass(t, "product__description"));
  const headings = elements(region, "h2");

  if (headings.length !== 1) throw new Error("Alshned primary donor heading boundary changed");

  const lines = region
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/p\s*>/gi, "\n")
    .split("\n")
    .map(visibleText)
    .filter(Boolean);

  const fields: Record<string, string> = {};

  for (const key of ["Exterior Color", "Engine", "Transmission"]) {
    const values = lines
      .filter((l) => l.startsWith(key + ":"))
      .map((l) => l.slice(key.length + 1).trim());

    if (values.length === 1 && values[0]) fields[key] = values[0];
  }

  const imageUrl = alshnedImage(product.image?.[0] ?? null);

  const visibleVins = vinClaims(lines.join("\n")),
    structuredVins = vinClaims(product.description);

  const stocks = [...new Set(product.offers.map((o) => o.sku ?? ""))];

  if (
    product.offers.some((o) => {
      const u = owned(o.url);

      return (
        !u || u.pathname !== URL.parse(card.url)?.pathname || !/^\?variant=\d+$/.test(u.search)
      );
    })
  )
    throw new Error("Alshned product offer escapes its native donor destination");

  return Schema.decodeUnknownSync(Donor)({
    card,
    title: product.name,
    heading: visibleText(headings[0]?.body ?? ""),
    brand: product.brand.name,
    vin: visibleVins[0] ?? "",
    jsonVin: structuredVins[0] ?? "",
    vinClaims: [...new Set([...visibleVins, ...structuredVins])],
    stock: stocks.length === 1 ? stocks[0] || null : null,
    active:
      product.offers.every(
        (o) =>
          o.availability === "http://schema.org/InStock" ||
          o.availability === "https://schema.org/InStock",
      ) &&
      !/\b(?:whole\s+(?:vehicle|car|donor)\s+(?:is\s+)?sold|(?:vehicle|car|donor)\s+(?:(?:has\s+been|is|was)\s+)?(?:sold|scrapped|removed))\b/i.test(
        visibleText(region),
      ),
    imageUrl,
    fields,
    bytes: Buffer.byteLength(raw),
  });
}

export const readDonor = (raw: string, card: Card) =>
  parseDocument(card.url, () => parseDonor(raw, card));
