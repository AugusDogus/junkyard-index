import {
  shopifyBalancedElements,
  shopifyContinuationControls,
  shopifyDonorConflictSignature,
  shopifyHasClass,
  shopifyHtmlAttribute,
  shopifyHtmlText,
  shopifyImageUrl,
  shopifyUniqueRegion,
  validateShopifyDocument,
  type ShopifyDonorRow,
  type ShopifyInventoryParseResult,
} from "../platforms/shopify-helpers.ts";
import { createShopifySingleCatalogSource } from "../platforms/shopify.ts";

const ORIGIN = "https://aloha.parts";
const OWNER_URL = `${ORIGIN}/`;
const CATALOG_URL = `${ORIGIN}/pages/yard`;

function decodeHawaiipartsVin(encoded: string | null): string | null {
  if (
    encoded === null ||
    !/^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)
  ) {
    return null;
  }

  let vin: string;

  try {
    vin = atob(encoded);
  } catch {
    return null;
  }

  return /^[A-Za-z0-9]{1,17}$/u.test(vin) ? vin : null;
}

export function parseHawaiipartsOwner(raw: string) {
  validateShopifyDocument(raw);

  if (
    !raw.includes('"streetAddress": "91-222 Olai St"') ||
    !raw.includes('"addressLocality": "Kapolei"') ||
    !raw.includes('"addressRegion": "HI"') ||
    !raw.includes('"postalCode": "96707"')
  ) {
    return {
      ok: false as const,
      detail: "Hawaii Parts physical Kapolei address changed or disappeared.",
    };
  }

  return { ok: true as const };
}

export function parseHawaiipartsInventory(raw: string): ShopifyInventoryParseResult {
  const owner = parseHawaiipartsOwner(raw);

  if (!owner.ok) throw new Error(owner.detail);

  const html = validateShopifyDocument(raw);

  const counts = shopifyBalancedElements(
    html,
    "span",
    (tag) => shopifyHtmlAttribute(tag, "id") === "hpy-count",
  );

  const total = Number(shopifyHtmlAttribute(counts[0]?.tag ?? "", "data-total"));
  const grid = shopifyUniqueRegion(html, (tag) => shopifyHtmlAttribute(tag, "id") === "hpy-grid");

  const cards = shopifyBalancedElements(grid, "article", (tag) => shopifyHasClass(tag, "hp-ycar"));

  if (
    counts.length !== 1 ||
    shopifyHtmlText(counts[0]?.body ?? "") !== `${total} cars in the yard` ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    total > 2000 ||
    cards.length !== total ||
    new Set(cards.map((card) => shopifyHtmlAttribute(card.tag, "id"))).size !== total ||
    shopifyContinuationControls(grid).length > 0
  ) {
    throw new Error("Hawaii Parts complete counted yard roster changed or is truncated.");
  }

  const donors = cards.map(({ tag, body }): ShopifyDonorRow => {
    const year = shopifyHtmlAttribute(tag, "data-year") ?? "";
    const make = shopifyHtmlAttribute(tag, "data-make") ?? "";
    const model = shopifyHtmlAttribute(tag, "data-model") ?? "";
    const id = shopifyHtmlAttribute(tag, "id") ?? "";

    if (!/^car-\d+$/u.test(id)) {
      throw new Error(
        `Hawaii Parts card anchor "${id}" is not the positional car-N form; markup changed.`,
      );
    }

    const titles = shopifyBalancedElements(body, "h2", (t) => shopifyHasClass(t, "hp-ycar__t"));

    const reveals = shopifyBalancedElements(body, "button", (t) =>
      shopifyHasClass(t, "hp-ycar__vin"),
    );

    const locations = shopifyBalancedElements(body, "span", (t) =>
      shopifyHasClass(t, "hp-ycar__loc"),
    );

    const vin = decodeHawaiipartsVin(shopifyHtmlAttribute(tag, "data-v"));
    const reasons: string[] = [];

    if (
      titles.length !== 1 ||
      shopifyHtmlText(titles[0]?.body ?? "") !== `${year} ${make} ${model}`
    ) {
      reasons.push("conflicting-native-heading");
    }

    if (reveals.length !== 1 || vin === null) {
      reasons.push("conflicting-native-identity");
    }

    if (
      locations.length !== 1 ||
      shopifyHtmlText(locations[0]?.body ?? "") !== "📍 Kapolei, Oahu"
    ) {
      reasons.push("unverified-physical-yard");
    }

    const imageTag = /<img\b[^>]*>/iu.exec(body)?.[0];

    const imageUrl = shopifyImageUrl(
      imageTag !== undefined ? shopifyHtmlAttribute(imageTag, "src") : null,
      ["cdn.shopify.com", "aloha.parts"],
    );

    const detailsUrl =
      vin === null ? `${CATALOG_URL}#${id}` : `${CATALOG_URL}?car=${vin.toLowerCase()}`;

    return {
      id,
      vin: vin ?? "",
      year,
      make,
      model,
      status: "active",
      reasons,
      detailsUrl,
      imageUrl,
      stockNumber: null,
      color: null,
      conflictSignature: shopifyDonorConflictSignature({
        year,
        make,
        model,
        status: "active",
        stockNumber: null,
        detailsUrl,
      }),
    };
  });

  // Do not pass `claimedTotal` here: `parseHawaiipartsInventory` already enforces
  // `cards.length === total` on the single complete roster HTML, so passing a yard
  // claimedTotal would cause a single repeated-VIN card to trigger `totalAccounted < claimedTotal`
  // and keep every departed prior car alive.
  return { donors };
}

export const HAWAIIPARTS_SOURCE = createShopifySingleCatalogSource({
  source: "hawaiiparts",
  baseUrl: ORIGIN,
  limitsPreset: "shopify-12s",
  requestProfile: "browser",
  ownerUrl: OWNER_URL,
  catalogUrl: CATALOG_URL,
  catalogMime: "text/html",
  validation: {
    requireVinCheckDigit: true,
  },
  yard: {
    code: "kapolei",
    name: "Hawaii Parts",
    operator: "AutoJapan LLC",
    address: "91-222 Olai St",
    city: "Kapolei",
    state: "HI",
    stateName: "Hawaii",
    postalCode: "96707",
    phone: "808-788-7424",
    email: "anton@usa.parts",
    websiteUrl: ORIGIN,
    lat: 21.299403051719,
    lng: -158.099812773634,
    initialMinimumCount: 14,
  },
  parseOwner: parseHawaiipartsOwner,
  parseInventory: parseHawaiipartsInventory,
});
