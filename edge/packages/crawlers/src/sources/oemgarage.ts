import { normalizeCanonicalMake } from "../engine/public.ts";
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

const ORIGIN = "https://oe-mgarage.com";
const OWNER_URL = `${ORIGIN}/`;
const CATALOG_URL = `${ORIGIN}/collections/vehicles-dismantled`;
const OEMGARAGE_PLACEHOLDER_RE = /^(?:unknown|none|null|n\/?a|[-?]+)$/iu;

const LICENSED_PREMISES = [
  "5818/20 Dawson Street, Hollywood FL 33023",
  "5808 Dawson Street, Hollywood FL 33023",
] as const;

const MONTHS = new Map<string, number>([
  ["Jan", 0],
  ["Feb", 1],
  ["Mar", 2],
  ["Apr", 3],
  ["May", 4],
  ["Jun", 5],
  ["Jul", 6],
  ["Aug", 7],
  ["Sep", 8],
  ["Oct", 9],
  ["Nov", 10],
  ["Dec", 11],
]);

const HEADER_RE = /^(\d{4})\s+(Mercedes-Benz|Land Rover|BMW|Audi|Mini|Porsche)\s+(.+)$/iu;

function oemgarageDonorId(raw: string): string | null {
  const parsed = shopifyOwnedUrl(raw, ORIGIN);

  if (parsed === null || parsed.search.length > 0) return null;

  return /^\/collections\/donor-([1-9]\d{0,6})$/u.exec(parsed.pathname)?.[1] ?? null;
}

function parseOemgarageDate(raw: string | undefined): string | null {
  const match =
    /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12]\d|3[01]), (\d{4})$/u.exec(
      raw ?? "",
    );

  if (match === null) return null;
  const month = MONTHS.get(match[1] ?? "");
  const day = Number(match[2]);
  const year = Number(match[3]);

  if (month === undefined) return null;
  const date = new Date(Date.UTC(year, month, day));

  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

function parseOemgarageImage(raw: string | null, donorId: string): string | null {
  const parsed = raw !== null ? URL.parse(raw) : null;

  return parsed !== null &&
    parsed.protocol === "https:" &&
    parsed.hostname === "cdn.shopify.com" &&
    parsed.username.length === 0 &&
    parsed.password.length === 0 &&
    parsed.hash.length === 0 &&
    new RegExp(
      `^/s/files/1/0538/3910/2142/files/donor-${donorId}-car[1-9]\\d*\\.(?:jpg|jpeg|png|webp)$`,
      "iu",
    ).test(parsed.pathname) &&
    /^\?v=\d+$/u.test(parsed.search)
    ? parsed.href
    : null;
}

function parseOemgarageDocument(raw: string): string {
  const html = validateShopifyDocument(raw, {
    strictSingleTags: true,
    rejectAccessControl: true,
  });

  const footers = shopifyBalancedElements(html, "footer");
  const contact = shopifyHtmlText(footers[0]?.body ?? "");

  if (
    footers.length !== 1 ||
    !LICENSED_PREMISES.some((address) => contact.includes(address)) ||
    !contact.includes("Sales@oe-mgarage.com") ||
    !contact.includes("954-882-3346")
  ) {
    throw new Error("oeM Garage native physical owner/address/contact changed.");
  }

  return html;
}

export function parseOemgarageOwner(raw: string) {
  let html: string;

  try {
    html = parseOemgarageDocument(raw);
  } catch (cause) {
    return {
      ok: false as const,
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const hasCatalogLink = shopifyBalancedElements(html, "a").some(
    (anchor) =>
      shopifyHtmlAttribute(anchor.tag, "href") === "/collections/vehicles-dismantled" &&
      shopifyHtmlText(anchor.body) === "Vehicles Dismantled",
  );

  return hasCatalogLink
    ? { ok: true as const }
    : { ok: false as const, detail: "oeM Garage owner no longer publishes its donor inventory." };
}

export function parseOemgarageCatalog(raw: string): ShopifyCatalogDirectoryPage {
  const html = parseOemgarageDocument(raw);
  const filterStart = raw.indexOf("var root = document.getElementById('DonorGrid-");
  const filterEnd = raw.indexOf("search.addEventListener('input', apply)", filterStart);

  const lists = shopifyBalancedElements(html, "ul", (tag) =>
    (shopifyHtmlAttribute(tag, "id") ?? "").startsWith("DonorList-"),
  );

  const list = lists[0];

  if (
    list === undefined ||
    lists.length !== 1 ||
    !shopifyHtmlText(html).includes("The vehicles we've parted out!") ||
    !raw.includes("var total = items.length;") ||
    !raw.includes("root.querySelectorAll('#DonorList-") ||
    filterStart < 0 ||
    filterEnd <= filterStart ||
    /\b(?:fetch|XMLHttpRequest)\s*\(/u.test(raw.slice(filterStart, filterEnd))
  ) {
    throw new Error("oeM Garage complete finite donor grid or client-only filtering changed.");
  }

  if (
    shopifyBalancedElements(list.body, "a").some((anchor) =>
      /[?&](?:page|cursor|offset)=/u.test(shopifyHtmlAttribute(anchor.tag, "href") ?? ""),
    )
  ) {
    throw new Error("oeM Garage donor grid has an unenumerated continuation.");
  }

  const rows = shopifyBalancedElements(list.body, "li");

  if (rows.length !== [...list.body.matchAll(/<li\b/giu)].length) {
    throw new Error("oeM Garage donor grid contains nested or incomplete cards.");
  }

  const cards: ShopifyCatalogCard[] = rows.map((row) => {
    if (!shopifyHasClass(row.tag, "collection-list__item")) {
      throw new Error("Unrecognized oeM Garage donor card.");
    }

    const links = shopifyBalancedElements(row.body, "a");
    const headings = shopifyBalancedElements(row.body, "h3");
    const titles = headings.map((h) => shopifyHtmlText(h.body));

    const urls = links.map(
      (a) => URL.parse(shopifyHtmlAttribute(a.tag, "href") ?? "", ORIGIN)?.href ?? "",
    );

    const url = urls[0] ?? "";
    const id = oemgarageDonorId(url);
    const title = titles[0] ?? "";

    if (
      id === null ||
      url !== `${ORIGIN}/collections/donor-${id}` ||
      links.length !== 2 ||
      new Set(urls).size !== 1 ||
      headings.length !== 2 ||
      new Set(titles).size !== 1 ||
      (shopifyHtmlAttribute(row.tag, "data-title") ?? "") !== title.toLowerCase()
    ) {
      throw new Error("oeM Garage donor link, duplicate card face or title binding changed.");
    }

    return {
      id,
      url,
      title,
      meta: shopifyHtmlAttribute(row.tag, "data-chassis") ?? "",
    };
  });

  const allDonorLinks = shopifyBalancedElements(html, "a").filter(
    (anchor) => oemgarageDonorId(shopifyHtmlAttribute(anchor.tag, "href") ?? "") !== null,
  );

  if (
    cards.length === 0 ||
    cards.length > 1000 ||
    new Set(cards.map((c) => c.id)).size !== cards.length ||
    allDonorLinks.length !== cards.length * 2
  ) {
    throw new Error(
      "oeM Garage donor enumeration has duplicate IDs or donors outside the finite grid.",
    );
  }

  return { page: 1, lastPage: 1, total: cards.length, cards, nextUrl: null };
}

export function parseOemgarageDetail(raw: string, card: ShopifyCatalogCard): ShopifyDonorRow {
  const html = parseOemgarageDocument(raw);

  if (shopifyCanonicalUrl(html) !== card.url) {
    throw new Error("oeM Garage donor canonical destination changed.");
  }

  const region = shopifyUniqueRegion(html, (tag) => shopifyHasClass(tag, "oemg-dh"));
  const headings = shopifyBalancedElements(region, "h2");
  const titles = shopifyBalancedElements(html, "h1");
  const subs = shopifyBalancedElements(region, "p", (tag) => shopifyHasClass(tag, "oemg-dh-sub"));

  const stockMatch = /^Stock #([1-9]\d*) · ([\d,]+) parts? in stock from this car$/u.exec(
    shopifyHtmlText(subs[0]?.body ?? ""),
  );

  const tables = shopifyBalancedElements(region, "table");

  if (
    headings.length !== 1 ||
    titles.length !== 1 ||
    subs.length !== 1 ||
    stockMatch === null ||
    stockMatch[1] !== card.id ||
    tables.length !== 1
  ) {
    throw new Error("oeM Garage required donor stock/join or metadata boundary changed.");
  }

  const fields = new Map<string, string>();

  for (const row of shopifyBalancedElements(tables[0]?.body ?? "", "tr")) {
    const keys = shopifyBalancedElements(row.body, "th");
    const values = shopifyBalancedElements(row.body, "td");
    const key = shopifyHtmlText(keys[0]?.body ?? "");

    if (keys.length !== 1 || values.length !== 1 || key.length === 0 || fields.has(key)) {
      throw new Error("oeM Garage donor field labels are malformed or duplicated.");
    }

    fields.set(key, shopifyHtmlText(values[0]?.body ?? ""));
  }

  const images = [...region.matchAll(/<img\b[^>]*>/giu)].filter(
    ([tag]) => shopifyHtmlAttribute(tag, "id") === "OemgDhMain",
  );

  const rawImage = images.length === 1 ? shopifyHtmlAttribute(images[0]?.[0] ?? "", "src") : null;

  const title = shopifyHtmlText(titles[0]?.body ?? "").replace(/^Collection:\s*/u, "");
  const header = shopifyHtmlText(headings[0]?.body ?? "");
  const stock = stockMatch[1];

  const headerMatch = HEADER_RE.exec(header);
  const yearStr = headerMatch?.[1] ?? "";
  const rawMake = headerMatch?.[2] ?? "";
  const make = rawMake.length > 0 ? normalizeCanonicalMake(rawMake) : "";
  const series = fields.get("Series");
  const suffix = series !== undefined && series.length > 0 ? ` (${series})` : "";
  const rawModel = headerMatch?.[3] ?? "";

  const model =
    suffix.length > 0 && rawModel.endsWith(suffix) ? rawModel.slice(0, -suffix.length) : rawModel;

  const stockSuffix = ` \u2014 Stock #${stock}`;
  const cardHeading = title.endsWith(stockSuffix) ? title.slice(0, -stockSuffix.length) : "";

  const withoutSeries = (value: string) =>
    suffix.length > 0 && value.endsWith(suffix) ? value.slice(0, -suffix.length) : value;

  const optional = (value: string | undefined) =>
    shopifyOptionalText(value, { placeholders: OEMGARAGE_PLACEHOLDER_RE, maxLength: 200 });

  const reasons: string[] = [];

  if (headerMatch === null || make.length === 0 || optional(model) === null) {
    reasons.push("missing-or-invalid-explicit-native-year-make-model");
  }

  if (
    title !== card.title ||
    withoutSeries(cardHeading) !== withoutSeries(header) ||
    stock !== card.id
  ) {
    reasons.push("conflicting-native-title-stock-or-donor-join");
  }

  const yearNum = /^\d{4}$/u.test(yearStr) ? Number(yearStr) : Number.NaN;

  return {
    id: card.id,
    vin: fields.get("VIN") ?? "",
    year: yearStr,
    make,
    model,
    status: "active",
    reasons,
    detailsUrl: card.url,
    imageUrl: parseOemgarageImage(rawImage, card.id),
    color: optional(fields.get("Exterior color")),
    stockNumber: stock,
    availableDate: parseOemgarageDate(fields.get("Arrived")),
    engine: optional(fields.get("Engine")),
    transmission: optional(fields.get("Transmission")),
    trim: null,
    conflictSignature: JSON.stringify([yearNum, make, model]),
  };
}

export const OEMGARAGE_SOURCE = createShopifyCatalogDetailSource({
  source: "oemgarage",
  baseUrl: ORIGIN,
  limitsPreset: "shopify-2.5s",
  requestProfile: "bot",
  ownerUrl: OWNER_URL,
  catalogUrl: CATALOG_URL,
  validation: {
    requireVinCheckDigit: false,
    minYear: 1886,
    useFetchedMaxYear: true,
    strictAlphaMakeModel: false,
  },
  yard: {
    code: "hollywood",
    name: "oeM Garage",
    operator: "oeM Garage / DOV Auto Sales",
    address: "5818/20 Dawson Street",
    city: "Hollywood",
    state: "FL",
    stateName: "Florida",
    postalCode: "33023",
    phone: "954-882-3346",
    email: "Sales@oe-mgarage.com",
    websiteUrl: ORIGIN,
    lat: 26.001033748906,
    lng: -80.203596588844,
    initialMinimumCount: 79,
  },
  parseOwner: parseOemgarageOwner,
  parseCatalogPage: parseOemgarageCatalog,
  parseDetail: parseOemgarageDetail,
});
