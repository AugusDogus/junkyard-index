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

const ORIGIN = "https://www.carsandpartshub.com";
const COLLECTION_URL = `${ORIGIN}/collections/donor-cars`;
const CATALOG_URL = `${COLLECTION_URL}/products.json?limit=250&page=1`;

const ProductSchema = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  handle: Schema.String.check(
    Schema.isPattern(/^vehicle-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
  ),
  tags: Schema.Array(Schema.String.check(Schema.isMaxLength(300))).check(Schema.isMaxLength(200)),
  variants: Schema.Array(Schema.Struct({ available: Schema.Boolean })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(100),
  ),
  images: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          src: Schema.NonEmptyString.check(Schema.makeFilter((u) => URL.parse(u) !== null)),
        }),
      ).check(Schema.isMaxLength(100)),
    ),
  ),
});

const CatalogSchema = Schema.Struct({
  products: Schema.Array(ProductSchema).check(Schema.isMinLength(1), Schema.isMaxLength(249)),
});

const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(CatalogSchema));

export function parseCarsandpartsOwner(raw: string) {
  const text = shopifyHtmlText(validateShopifyDocument(raw));

  if (
    !text.includes("CarsAndPartsHub") ||
    !text.includes(
      "Every part we sell came off one of these cars, dismantled by hand in Lumberton, NJ.",
    ) ||
    !text.includes("donor cars")
  ) {
    return {
      ok: false as const,
      detail: "CarsAndPartsHub donor collection or Lumberton yard attribution changed.",
    };
  }

  return { ok: true as const };
}

export function parseCarsandpartsInventory(raw: string): ShopifyInventoryParseResult {
  const data = decodeCatalog(raw);

  if (
    new Set(data.products.map((row) => row.id)).size !== data.products.length ||
    new Set(data.products.map((row) => row.handle)).size !== data.products.length ||
    data.products.some((row) => !row.tags.includes("type_VEHICLE"))
  ) {
    throw new Error("CarsAndPartsHub unique donor collection membership changed.");
  }

  const donors = data.products.map((row): ShopifyDonorRow => {
    const reasons: string[] = [];

    const field = (prefix: string, required = false): string => {
      const values = row.tags
        .filter((tag) => tag.startsWith(prefix))
        .map((tag) => tag.slice(prefix.length).trim());

      if (required && (values.length !== 1 || values[0]?.length === 0)) {
        reasons.push(`missing-or-conflicting-${prefix}`);
      }

      return values.length === 1 ? (values[0] ?? "") : "";
    };

    const vin = field("vin_", true);

    const years = row.tags.flatMap((tag) => {
      const match = /^veh_production_year_(\d{4})$/u.exec(tag);

      return match?.[1] !== undefined ? [match[1]] : [];
    });

    const year = years.length === 1 ? (years[0] ?? "") : "";

    if (year.length === 0) reasons.push("missing-or-conflicting-production-year");

    const make = field("make_", true);
    const model = field("model_", true);

    for (const [prefix, value] of [
      ["veh_make_", make],
      ["veh_model_", model],
    ] as const) {
      const secondary = field(prefix);

      if (secondary.length > 0 && secondary.toLowerCase() !== value.toLowerCase()) {
        reasons.push(`conflicting-${prefix}`);
      }
    }

    const status = row.variants.some((variant) => variant.available) ? "active" : "excluded";
    const detailsUrl = `${ORIGIN}/products/${row.handle}?view=donor`;
    const stockNumber = field("stock_id_") || null;
    const color = field("veh_exterior_color_") || null;
    const firstImage = row.images?.[0]?.src ?? null;

    return {
      id: String(row.id),
      vin,
      year,
      make,
      model,
      status,
      reasons,
      detailsUrl,
      stockNumber,
      color,
      imageUrl: shopifyImageUrl(firstImage, ["cdn.shopify.com"]),
      conflictSignature: shopifyDonorConflictSignature({
        year,
        make,
        model,
        status,
        stockNumber,
        detailsUrl,
      }),
    };
  });

  return { donors };
}

export const CARSANDPARTS_SOURCE = createShopifySingleCatalogSource({
  source: "carsandparts",
  baseUrl: ORIGIN,
  limitsPreset: "shopify-12s",
  requestProfile: "browser",
  ownerUrl: COLLECTION_URL,
  catalogUrl: CATALOG_URL,
  catalogMime: "application/json",
  validation: {
    requireVinCheckDigit: true,
  },
  yard: {
    code: "lumberton",
    name: "CarsAndPartsHub",
    operator: "CarsAndPartsHub / Recycar",
    address: "1807 Route 38",
    city: "Lumberton",
    state: "NJ",
    stateName: "New Jersey",
    postalCode: "08048",
    phone: "640-202-3856",
    email: null,
    websiteUrl: ORIGIN,
    lat: 39.9775847,
    lng: -74.7554689,
    initialMinimumCount: 25,
  },
  parseOwner: parseCarsandpartsOwner,
  parseInventory: parseCarsandpartsInventory,
});
