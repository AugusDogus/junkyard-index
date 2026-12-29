import { Schema } from "../engine/public.ts";
import {
  shopifyDonorConflictSignature,
  shopifyHtmlText,
  shopifyImageUrl,
  validateShopifyDocument,
  type ShopifyDonorRow,
  type ShopifyInventoryParseResult,
} from "../platforms/shopify-helpers.ts";
import { createShopifySingleCatalogSource } from "../platforms/shopify.ts";

const ORIGIN = "https://modernmusclesalvage.com";
const CONTACT_URL = `${ORIGIN}/policies/contact-information`;
const FEED_URL = "https://hooks.modernmusclesalvage.com/api/storefront/vehicles";

const VehicleSchema = Schema.Struct({
  stock_number: Schema.NonEmptyString.check(Schema.isMaxLength(100)),
  year: Schema.NullOr(Schema.Int),
  make: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  vin: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  image_urls: Schema.Array(
    Schema.NonEmptyString.check(Schema.makeFilter((u) => URL.parse(u) !== null)),
  ).check(Schema.isMaxLength(100)),
  availability_state: Schema.Literals(["available", "new_arrival", "not_online", "sold_out"]),
  list_visible: Schema.Boolean,
});

const FeedSchema = Schema.Struct({
  schema_version: Schema.Literal(1),
  vehicle_count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 })),
  listed_vehicle_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  vehicles: Schema.Array(VehicleSchema).check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  next: Schema.optionalKey(Schema.Unknown),
  next_page: Schema.optionalKey(Schema.Unknown),
  has_more: Schema.optionalKey(Schema.Unknown),
  pagination: Schema.optionalKey(Schema.Unknown),
});

const decodeFeed = Schema.decodeUnknownSync(Schema.fromJsonString(FeedSchema));

export function parseModernmuscleOwner(raw: string) {
  const text = shopifyHtmlText(validateShopifyDocument(raw));

  if (
    !text.includes("Contact Modern Muscle Salvage") ||
    !text.includes("15980 32 Mile Rd Ray, MI 48096")
  ) {
    return {
      ok: false as const,
      detail: "Modern Muscle Salvage physical Ray address changed or disappeared.",
    };
  }

  return { ok: true as const };
}

export function parseModernmuscleInventory(raw: string): ShopifyInventoryParseResult {
  let data: typeof FeedSchema.Type;

  try {
    data = decodeFeed(raw);
  } catch {
    throw new Error("Modern Muscle feed is not complete valid JSON; no raw feed data retained.");
  }

  for (const control of [data.next, data.next_page, data.has_more, data.pagination]) {
    if (control !== undefined && control !== null && control !== false) {
      throw new Error("Modern Muscle introduced unverified pagination controls.");
    }
  }

  if (
    data.vehicle_count !== data.vehicles.length ||
    data.listed_vehicle_count !== data.vehicles.filter((v) => v.list_visible).length ||
    new Set(data.vehicles.map((v) => v.stock_number)).size !== data.vehicles.length
  ) {
    throw new Error(
      "Modern Muscle complete donor count, visibility count or unique stock frontier changed.",
    );
  }

  const donors = data.vehicles.map((v): ShopifyDonorRow => {
    const year = v.year !== null ? String(v.year) : "";
    const make = v.make ?? "";
    const model = v.model ?? "";

    const status =
      v.list_visible &&
      (v.availability_state === "available" || v.availability_state === "new_arrival")
        ? "active"
        : "excluded";

    const detailsUrl = `${ORIGIN}/pages/shop-by-vehicle?stock=${encodeURIComponent(v.stock_number)}`;

    return {
      id: v.stock_number,
      vin: v.vin ?? "",
      year,
      make,
      model,
      status,
      reasons: [],
      detailsUrl,
      imageUrl: shopifyImageUrl(v.image_urls[0] ?? null, ["hooks.modernmusclesalvage.com"]),
      color: v.color,
      stockNumber: v.stock_number,
      conflictSignature: shopifyDonorConflictSignature({
        year,
        make,
        model,
        status,
        stockNumber: v.stock_number,
        detailsUrl,
      }),
    };
  });

  return { donors };
}

export const MODERNMUSCLE_SOURCE = createShopifySingleCatalogSource({
  source: "modernmuscle",
  baseUrl: ORIGIN,
  limitsPreset: "shopify-12s-8mb",
  requestProfile: "browser",
  ownerUrl: CONTACT_URL,
  catalogUrl: FEED_URL,
  catalogMime: "application/json",
  validation: {
    requireVinCheckDigit: true,
  },
  yard: {
    code: "ray",
    name: "Modern Muscle Salvage",
    operator: "Modern Muscle Salvage",
    address: "15980 32 Mile Rd",
    city: "Ray",
    state: "MI",
    stateName: "Michigan",
    postalCode: "48096",
    phone: "586-473-6538",
    email: "store@modernmusclesalvage.com",
    websiteUrl: ORIGIN,
    lat: 42.805030568101,
    lng: -82.97065485201,
    initialMinimumCount: 115,
  },
  parseOwner: parseModernmuscleOwner,
  parseInventory: parseModernmuscleInventory,
});
