import { Schema } from "../engine/public.ts";
import {
  createShopifyPaginatedCatalogSource,
  shopifyDonorConflictSignature,
  shopifyHtmlText,
  validateShopifyDocument,
  type ShopifyDonorRow,
  type ShopifyPaginatedCatalogPage,
} from "../platforms/shopify.ts";

const ORIGIN = "https://www.spartanauto.parts";
const OWNER_URL = `${ORIGIN}/auto-catalog`;
const API_URL = "https://api.spartanauto.parts/api/vehicles";
const IMAGE_ORIGIN = "https://api.spartanauto.parts";

const IMAGE_PATH_RE = /^\/storage\/vehicles\/[a-zA-Z0-9_.-]+$/u;

const RawDonorSchema = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  type: Schema.Literals(["auto", "truck"]),
  stock: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
  vin: Schema.String.check(Schema.isMaxLength(100)),
  year: Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 })),
  make: Schema.String.check(Schema.isMaxLength(100)),
  model: Schema.String.check(Schema.isMaxLength(300)),
  color: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  images: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(Schema.String.check(Schema.isPattern(IMAGE_PATH_RE))).check(
        Schema.isMaxLength(256),
      ),
    ),
  ),
});

const SpartanPageSchema = Schema.Struct({
  data: Schema.Array(RawDonorSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  meta: Schema.Struct({
    current_page: Schema.Int,
    last_page: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
    per_page: Schema.Literal(12),
    from: Schema.Int,
    to: Schema.Int,
    total: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2400 })),
  }),
});

const decodePage = Schema.decodeUnknownSync(Schema.fromJsonString(SpartanPageSchema));

export function parseSpartanOwner(raw: string) {
  const text = shopifyHtmlText(validateShopifyDocument(raw));

  if (
    !text.includes("Spartan Auto") ||
    !text.includes("1555 Bishop Rd, Inman, SC 29349") ||
    !text.includes("529-9400")
  ) {
    return {
      ok: false as const,
      detail: "Spartan catalog no longer establishes the Inman yard.",
    };
  }

  return { ok: true as const };
}

export function parseSpartanPage(
  raw: string,
  partition: string,
  page: number,
): ShopifyPaginatedCatalogPage {
  if (partition !== "auto" && partition !== "truck") {
    throw new Error(`Invalid Spartan partition "${partition}".`);
  }

  const parsed = decodePage(raw);
  const m = parsed.meta;

  if (
    m.current_page !== page ||
    m.last_page !== Math.ceil(m.total / 12) ||
    page > m.last_page ||
    m.from !== (page - 1) * 12 + 1 ||
    m.to !== Math.min(page * 12, m.total) ||
    parsed.data.length !== m.to - m.from + 1 ||
    parsed.data.some((row) => row.type !== partition)
  ) {
    throw new Error(`Spartan ${partition} page ${page} has incomplete or foreign membership.`);
  }

  const donors = parsed.data.map((row): ShopifyDonorRow => {
    const year = String(row.year);

    const stockNumber =
      row.stock !== undefined && row.stock !== null && row.stock.length > 0 ? row.stock : null;

    const detailsUrl = `${ORIGIN}/${row.type}-catalog/${row.id}`;
    const firstImg = row.images?.[0] ?? null;

    return {
      id: String(row.id),
      vin: row.vin,
      year,
      make: row.make,
      model: row.model,
      status: "active",
      reasons: [],
      detailsUrl,
      imageUrl: firstImg !== null ? `${IMAGE_ORIGIN}${firstImg}` : null,
      color: row.color ?? null,
      stockNumber,
      conflictSignature: shopifyDonorConflictSignature({
        year,
        make: row.make,
        model: row.model,
        status: "active",
        stockNumber,
        detailsUrl,
      }),
    };
  });

  const next =
    page < m.last_page
      ? { partition, page: page + 1 }
      : partition === "auto"
        ? { partition: "truck", page: 1 }
        : null;

  return {
    donors,
    partitionTotal: m.total,
    lastPage: m.last_page,
    next,
  };
}

export const SPARTAN_SOURCE = createShopifyPaginatedCatalogSource({
  source: "spartan",
  baseUrl: ORIGIN,
  limitsPreset: "shopify-12s",
  ownerUrl: OWNER_URL,
  firstPartition: "auto",
  pageMime: "application/json",
  pageDeferrableStatuses: [403, 503],
  pageUrl: (partition, page) => `${API_URL}?type=${partition}&page=${page}`,
  yard: {
    code: "inman",
    name: "Spartan Auto & Heavy Truck Parts",
    operator: "Spartan Auto & Heavy Truck Parts",
    address: "1555 Bishop Road",
    city: "Inman",
    state: "SC",
    stateName: "South Carolina",
    postalCode: "29349",
    phone: "864-529-9400",
    email: "spartanautoparts@gmail.com",
    websiteUrl: `${ORIGIN}/`,
    lat: 35.0532148,
    lng: -82.0641628,
    initialMinimumCount: 323,
  },
  parseOwner: parseSpartanOwner,
  parsePage: parseSpartanPage,
});
