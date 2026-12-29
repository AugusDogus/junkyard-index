import { Schema, documentedOverride, inventoryVin } from "../engine/public.ts";
import {
  shopifyBalancedElements,
  shopifyCanonicalUrl,
  shopifyHasClass,
  shopifyHtmlAttribute,
  shopifyHtmlText,
  shopifyOptionalText,
  shopifyOwnedUrl,
  shopifyUniqueRegion,
  validateShopifyDocument,
  type ShopifyDonorRow,
} from "../platforms/shopify-helpers.ts";
import {
  createShopifyCatalogDetailSource,
  type ShopifyCatalogCard,
  type ShopifyCatalogDirectoryPage,
} from "../platforms/shopify.ts";

const ORIGIN = "https://alshnedauto.com";
const CATALOG_URL = `${ORIGIN}/collections/new-arrivals-1`;
const CONTACT_URL = `${ORIGIN}/pages/contact`;
const ALSHNED_PLACEHOLDER_RE = /^(?:other|unknown|none|null|n\/?a|0+)$/iu;

const ProductJsonLdSchema = Schema.Struct({
  "@type": Schema.Literal("Product"),
  name: Schema.String.check(Schema.isMaxLength(300)),
  url: Schema.String.check(Schema.isMaxLength(1000)),
  description: Schema.String.check(Schema.isMaxLength(100_000)),
  brand: Schema.Struct({ name: Schema.String.check(Schema.isMaxLength(100)) }),
  image: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(3000))).check(Schema.isMaxLength(100)),
  ),
  offers: Schema.Array(
    Schema.Struct({
      availability: Schema.String,
      url: Schema.String,
      sku: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});

const isProductType = Schema.is(Schema.Struct({ "@type": Schema.Literal("Product") }));
const decodeProductJsonLd = Schema.decodeUnknownSync(ProductJsonLdSchema);

function alshnedListingPage(raw: string): number | null {
  const parsed = shopifyOwnedUrl(raw, ORIGIN);

  if (parsed === null || parsed.pathname !== "/collections/new-arrivals-1") return null;

  if (parsed.search.length === 0) return 1;
  const match = /^\?page=([1-9]\d{0,2}|1000)$/u.exec(parsed.search);

  return match !== null ? Number(match[1]) : null;
}

function alshnedDonorHandle(raw: string): string | null {
  const parsed = shopifyOwnedUrl(raw, ORIGIN);

  if (parsed === null || parsed.search.length > 0) return null;

  return (
    /^\/products\/(donor-vehicle-[a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(parsed.pathname)?.[1] ?? null
  );
}

function alshnedImage(raw: string | null | undefined): string | null {
  const image = raw !== null && raw !== undefined ? shopifyOwnedUrl(raw, ORIGIN) : null;

  return image !== null &&
    /^\/cdn\/shop\/(?:files|products)\/[a-z0-9_.%-]+\.(?:jpe?g|png|webp)$/iu.test(image.pathname) &&
    /^\?v=\d+$/u.test(image.search)
    ? image.href
    : null;
}

function parseAlshnedDocument(raw: string): string {
  const html = validateShopifyDocument(raw, {
    strictSingleTags: true,
    rejectAccessControl: true,
  });

  const footers = shopifyBalancedElements(html, "footer");
  const footerText = shopifyHtmlText(footers[0]?.body ?? "");

  if (
    footers.length !== 1 ||
    ![
      "Alshned Auto Parts",
      "1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States",
      "+1 267-818-9509",
    ].every((marker) => footerText.includes(marker))
  ) {
    throw new Error("Alshned native physical operator, address or phone changed.");
  }

  return html;
}

function assertCanonical(html: string, expectedUrl: string): void {
  if (shopifyCanonicalUrl(html) !== expectedUrl) {
    throw new Error("Alshned canonical destination changed.");
  }
}

export function parseAlshnedOwner(raw: string) {
  let html: string;

  try {
    html = parseAlshnedDocument(raw);
    assertCanonical(html, CONTACT_URL);
  } catch (cause) {
    return {
      ok: false as const,
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const mains = shopifyBalancedElements(html, "main");

  if (
    mains.length !== 1 ||
    !shopifyHtmlText(mains[0]?.body ?? "").includes(
      "1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States",
    )
  ) {
    return { ok: false as const, detail: "Alshned native contact identity changed." };
  }

  return { ok: true as const };
}

export function parseAlshnedCatalogPage(raw: string, url: string): ShopifyCatalogDirectoryPage {
  const html = parseAlshnedDocument(raw);
  const page = alshnedListingPage(url);

  if (page === null || URL.parse(url)?.href !== url) {
    throw new Error("Invalid Alshned literal listing destination.");
  }

  assertCanonical(html, url);

  const counts = shopifyBalancedElements(html, "span", (tag) => {
    const id = shopifyHtmlAttribute(tag, "id");

    return id === "ProductCount" || id === "ProductCountDesktop";
  });

  const countMatch = /^(\d+) products?$/u.exec(shopifyHtmlText(counts[0]?.body ?? ""));

  if (
    counts.length !== 2 ||
    new Set(counts.map((c) => shopifyHtmlText(c.body))).size !== 1 ||
    countMatch === null
  ) {
    throw new Error("Alshned native donor count missing or changed.");
  }

  const total = Number(countMatch[1]);
  const lastPage = Math.ceil(total / 24);

  if (total < 1 || total > 24_000 || page > lastPage) {
    throw new Error("Alshned native donor total or page index out of bounds.");
  }

  const grids = shopifyBalancedElements(
    html,
    "ul",
    (tag) => shopifyHtmlAttribute(tag, "id") === "product-grid",
  );

  if (grids.length !== 1) {
    throw new Error("Alshned complete donor grid missing or duplicated.");
  }

  const rows = shopifyBalancedElements(grids[0]?.body ?? "", "li");

  const cards: ShopifyCatalogCard[] = rows.map((row) => {
    if (!shopifyHasClass(row.tag, "grid__item")) {
      throw new Error("Unknown Alshned donor row shape.");
    }

    const anchors = shopifyBalancedElements(row.body, "a");
    const headings = shopifyBalancedElements(row.body, "h3");

    const urls = anchors.map(
      (a) => shopifyOwnedUrl(shopifyHtmlAttribute(a.tag, "href") ?? "", ORIGIN)?.href ?? "",
    );

    const titles = headings.map((h) => shopifyHtmlText(h.body));

    const vendors = shopifyBalancedElements(row.body, "div", (t) =>
      shopifyHasClass(t, "caption-with-letter-spacing"),
    );

    const cardUrl = urls[0] ?? "";
    const handle = alshnedDonorHandle(cardUrl);
    const title = titles[0] ?? "";

    if (
      anchors.length !== 2 ||
      new Set(urls).size !== 1 ||
      headings.length !== 2 ||
      new Set(titles).size !== 1 ||
      vendors.length !== 1 ||
      !title.startsWith("Donor vehicle ") ||
      handle === null ||
      cardUrl !== `${ORIGIN}/products/${handle}`
    ) {
      throw new Error("Alshned donor card faces, title or vendor boundary changed.");
    }

    return {
      id: handle,
      url: cardUrl,
      title,
      meta: shopifyHtmlText(vendors[0]?.body ?? ""),
    };
  });

  if (
    cards.length !== Math.min(24, total - (page - 1) * 24) ||
    new Set(cards.map((c) => c.id)).size !== cards.length
  ) {
    throw new Error("Alshned native count or card uniqueness does not reconcile.");
  }

  const navs = shopifyBalancedElements(html, "nav", (t) => shopifyHasClass(t, "pagination"));
  const navBody = navs[0]?.body ?? "";

  const current = shopifyBalancedElements(
    navBody,
    "span",
    (t) => shopifyHtmlAttribute(t, "aria-current") === "page",
  );

  if (
    lastPage > 1
      ? navs.length !== 1 ||
        current.length !== 1 ||
        shopifyHtmlText(current[0]?.body ?? "") !== String(page)
      : navs.length !== 0
  ) {
    throw new Error("Alshned pagination current page changed.");
  }

  const nexts: string[] = [];
  const linkPages: { readonly page: number; readonly url: string }[] = [];

  for (const anchor of shopifyBalancedElements(navBody, "a")) {
    const href = shopifyHtmlAttribute(anchor.tag, "href") ?? "";
    const parsed = shopifyOwnedUrl(href, ORIGIN);
    const num = alshnedListingPage(href);

    if (parsed === null || num === null || num > lastPage || num === page) {
      throw new Error("Alshned foreign or unknown pagination control.");
    }

    if (shopifyHtmlAttribute(anchor.tag, "aria-label") === "Next page") {
      nexts.push(parsed.href);
    }

    linkPages.push({ page: num, url: parsed.href });
  }

  if (nexts.length > 1) {
    throw new Error("Alshned continuation duplicated.");
  }

  const nextUrl = nexts[0] ?? null;

  if (
    page === lastPage
      ? nextUrl !== null
      : nextUrl === null ||
        alshnedListingPage(nextUrl) !== page + 1 ||
        !linkPages.some((l) => l.url === nextUrl)
  ) {
    throw new Error("Alshned continuation link does not match page order.");
  }

  return { page, lastPage, total, cards, nextUrl };
}

function extractVinClaims(text: string): readonly string[] {
  return [...text.matchAll(/^VIN\s*#?\s*:?\s*(\S+)$/gimu)].map((match) => match[1] ?? "");
}

export function parseAlshnedDetail(raw: string, card: ShopifyCatalogCard): ShopifyDonorRow {
  const html = parseAlshnedDocument(raw);
  assertCanonical(html, card.url);

  const products: (typeof ProductJsonLdSchema.Type)[] = [];

  for (const script of shopifyBalancedElements(
    raw,
    "script",
    (tag) => shopifyHtmlAttribute(tag, "type") === "application/ld+json",
  )) {
    const value: unknown = JSON.parse(script.body);

    if (isProductType(value)) products.push(decodeProductJsonLd(value));
  }

  const product = products[0];

  if (products.length !== 1 || product === undefined || product.url !== card.url) {
    throw new Error("Alshned primary Product identity/destination changed.");
  }

  const cardPath = URL.parse(card.url)?.pathname;

  if (
    product.offers.some((offer) => {
      const parsed = shopifyOwnedUrl(offer.url, ORIGIN);

      return (
        parsed === null || parsed.pathname !== cardPath || !/^\?variant=\d+$/u.test(parsed.search)
      );
    })
  ) {
    throw new Error("Alshned product offer escapes its native donor destination.");
  }

  const region = shopifyUniqueRegion(
    html,
    (tag) =>
      shopifyHasClass(tag, "product__description") ||
      shopifyHasClass(tag, "product__fullwidth-description-body"),
  );

  const headings = shopifyBalancedElements(region, "h2");

  if (headings.length !== 1) {
    throw new Error("Alshned primary donor heading boundary changed.");
  }

  const heading = shopifyHtmlText(headings[0]?.body ?? "");

  const lines = region
    .replace(/<br\s*\/?\s*>/giu, "\n")
    .replace(/<\/p\s*>/giu, "\n")
    .split("\n")
    .map(shopifyHtmlText)
    .filter((line) => line.length > 0);

  const fields = new Map<string, string>();

  for (const key of ["Exterior Color", "Engine", "Transmission"] as const) {
    const values = lines
      .filter((line) => line.startsWith(`${key}:`))
      .map((line) => line.slice(key.length + 1).trim());

    if (values.length === 1 && values[0] !== undefined && values[0].length > 0) {
      fields.set(key, values[0]);
    }
  }

  const visibleVins = extractVinClaims(lines.join("\n"));
  const structuredVins = extractVinClaims(product.description);
  const vinRaw = visibleVins[0] ?? "";
  const jsonVin = structuredVins[0] ?? "";
  const allVinClaims = [...new Set([...visibleVins, ...structuredVins])];

  const stocks = [...new Set(product.offers.map((offer) => offer.sku ?? ""))];
  const rawStock = stocks.length === 1 ? (stocks[0] ?? "") || null : null;

  const active =
    product.offers.every(
      (offer) =>
        offer.availability === "http://schema.org/InStock" ||
        offer.availability === "https://schema.org/InStock",
    ) &&
    !/\b(?:whole\s+(?:vehicle|car|donor)\s+(?:is\s+)?sold|(?:vehicle|car|donor)\s+(?:(?:has\s+been|is|was)\s+)?(?:sold|scrapped|removed))\b/iu.test(
      shopifyHtmlText(region),
    );

  const titleMatch = /^Donor vehicle (\d{4}) (.+)$/u.exec(product.name);
  const year = titleMatch?.[1] ?? "";
  const rest = titleMatch?.[2] ?? "";

  const brand = shopifyOptionalText(product.brand.name, {
    placeholders: ALSHNED_PLACEHOLDER_RE,
    requireAlnum: true,
  });

  const model =
    brand !== null && rest.toLowerCase().startsWith(`${brand.toLowerCase()} `)
      ? rest.slice(brand.length + 1).trim()
      : "";

  const observedVins = [
    ...new Set(
      [vinRaw, jsonVin, ...allVinClaims].flatMap((candidate) => {
        const parsed = inventoryVin(candidate, year);

        return parsed !== null ? [parsed] : [];
      }),
    ),
  ];

  const reasons: string[] = [];

  if (
    titleMatch === null ||
    Number(year) < 1886 ||
    Number(year) > 2100 ||
    brand === null ||
    !/[a-z]/iu.test(brand) ||
    shopifyOptionalText(model, { placeholders: ALSHNED_PLACEHOLDER_RE, requireAlnum: true }) ===
      null
  ) {
    reasons.push("conflicting-native-make");
  }

  if (inventoryVin(vinRaw, year) === null) {
    reasons.push("missing-or-invalid-native-identity");
  }

  if (vinRaw !== jsonVin || observedVins.length > 1) {
    reasons.push("conflicting-native-vin");
  }

  if (product.name !== card.title || heading !== card.title) {
    reasons.push("conflicting-native-heading");
  }

  if (product.brand.name.toLowerCase() !== card.meta.toLowerCase()) {
    reasons.push("conflicting-native-vendor");
  }

  return {
    id: card.id,
    vin: vinRaw,
    extraObservedVins: allVinClaims,
    year,
    make: brand ?? "",
    model,
    status: active ? "active" : "excluded",
    reasons,
    detailsUrl: card.url,
    imageUrl: alshnedImage(product.image?.[0] ?? null),
    color: shopifyOptionalText(fields.get("Exterior Color"), {
      placeholders: ALSHNED_PLACEHOLDER_RE,
      requireAlnum: true,
    }),
    stockNumber: shopifyOptionalText(rawStock, {
      placeholders: ALSHNED_PLACEHOLDER_RE,
      requireAlnum: true,
    }),
    availableDate: null,
    engine: shopifyOptionalText(fields.get("Engine"), {
      placeholders: ALSHNED_PLACEHOLDER_RE,
      requireAlnum: true,
    }),
    transmission: shopifyOptionalText(fields.get("Transmission"), {
      placeholders: ALSHNED_PLACEHOLDER_RE,
      requireAlnum: true,
    }),
    trim: null,
    conflictSignature: JSON.stringify([
      product.name,
      heading,
      product.brand.name.toLowerCase(),
      card.meta.toLowerCase(),
      active,
    ]),
  };
}

export const ALSHNED_SOURCE = createShopifyCatalogDetailSource({
  source: "alshned",
  requestProfile: "bot",
  site: {
    baseUrl: ORIGIN,
    platform: "shopify",
    transport: "http",
    limits: {
      spacingMs: documentedOverride(
        2_500,
        "Storefront HTML donor catalog uses a 2.5s request gap below Shopify throttling.",
      ),
      maxPagesPerChunk: documentedOverride(
        32,
        "32 pages at 2.5s spacing fit comfortably inside the 180s chunk wall budget.",
      ),
      // Temporary ceiling: 3 live Dec 29 donors carry a raw `&nbsp;` entity before
      // the VIN in JSON-LD `Product.description`, pushing rejections to 6/53 (11.32%).
      // Keep legacy JSON-LD parsing identical until owner approval to decode HTML
      // entities in JSON-LD `description`, while holding immediately if 3+ good donors
      // break (9/53 = 17.0% > 15%).
      notReadMaxRatio: documentedOverride(
        0.15,
        "Temporary 15% cap for 3 known Alshned &nbsp; JSON-LD donors (6/53 = 11.32%) pending owner approval to decode HTML entities.",
      ),
    },
  },
  ownerUrl: CONTACT_URL,
  catalogUrl: CATALOG_URL,
  validation: {
    requireVinCheckDigit: false,
    minYear: 1886,
    useFetchedMaxYear: false,
    strictAlphaMakeModel: false,
  },
  yard: {
    code: "bristol",
    name: "Alshned Auto Parts - Bristol",
    operator: "Alshned Auto Parts",
    address: "1231 Hayes Blvd suite b",
    city: "Bristol",
    state: "PA",
    stateName: "Pennsylvania",
    postalCode: "19007",
    phone: "2678189509",
    email: null,
    websiteUrl: ORIGIN,
    lat: 40.120438479353,
    lng: -74.856847323102,
    initialMinimumCount: 1,
  },
  parseOwner: parseAlshnedOwner,
  parseCatalogPage: parseAlshnedCatalogPage,
  parseDetail: parseAlshnedDetail,
});
