import { Schema, inventoryVin, normalizeCanonicalMake } from "../engine/public.ts";
import { shopifyOptionalText, type ShopifyDonorRow } from "../platforms/shopify-helpers.ts";
import { createShopifyProductsAggregateSource } from "../platforms/shopify-products-aggregate.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://jandjautowrecking.com";
const CATALOG_URL = `${ORIGIN}/collections/all`;
const PAGE_SIZE = 250;
const MAX_PAGES = 300;
const MAX_DONORS = 15_000;
const JANDJ_PLACEHOLDER_RE = /^(?:unknown|other|n\/?a|null|none|undefined|[-?]+)$/iu;

const ProductSchema = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  created_at: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ProductsPageSchema = Schema.Struct({
  products: Schema.Array(ProductSchema),
});

const decodeProductsPage = Schema.decodeUnknownSync(Schema.fromJsonString(ProductsPageSchema));

/**
 * Compact tuple stored per unique VIN in cursor state to keep serialized
 * checkpoint payloads small across ~90+ Shopify `/products.json` pages:
 * `[year, make, model, trim, stockNumber, color, engine, transmission, earliestDate, latestDate, conflictFlag]`.
 */
type CompactJandjDonor = readonly [
  number | null,
  string,
  string,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  0 | 1,
];

type JandjAccumulator = Readonly<Record<string, CompactJandjDonor>>;

interface JandjFoldResult {
  readonly productCount: number;
  readonly productsWithoutVin: number;
  readonly acc: JandjAccumulator;
}

function tagValue(
  tags: readonly string[],
  prefix: string,
  excludePrefixes: readonly string[] = [],
): string | null {
  for (const raw of tags) {
    if (!raw.startsWith(prefix)) continue;

    if (excludePrefixes.some((excluded) => raw.startsWith(excluded))) continue;
    const value = raw.slice(prefix.length).trim();

    if (value.length > 0) return value;
  }

  return null;
}

function parseIsoDatePrefix(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(raw.trim());
  const iso = match?.[1];

  if (iso === undefined) return null;
  const parsed = new Date(`${iso}T00:00:00Z`);

  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

function formatEngineLitres(rawLitres: string | null): string | null {
  if (rawLitres === null) return null;
  const trimmed = rawLitres.trim();

  if (trimmed.length === 0) return null;

  if (/l$/iu.test(trimmed)) return trimmed.toUpperCase();
  const num = Number(trimmed);

  if (!Number.isFinite(num) || num <= 0 || num > 25) return null;

  return Number.isInteger(num) ? `${num}.0L` : `${num}L`;
}

function parseYear(raw: string | null): number | null {
  if (raw === null || !/^\d{4}$/u.test(raw)) return null;
  const num = Number(raw);

  return Number.isSafeInteger(num) && num >= 1900 && num <= 2100 ? num : null;
}

function mergeCompactDonor(
  existing: CompactJandjDonor,
  incoming: CompactJandjDonor,
): CompactJandjDonor {
  const year = existing[0] ?? incoming[0];
  const make = existing[1] || incoming[1];
  const model = existing[2] || incoming[2];

  const claimMismatch =
    (existing[0] !== null && incoming[0] !== null && existing[0] !== incoming[0]) ||
    (existing[1] !== "" &&
      incoming[1] !== "" &&
      existing[1].toUpperCase() !== incoming[1].toUpperCase()) ||
    (existing[2] !== "" &&
      incoming[2] !== "" &&
      existing[2].toUpperCase() !== incoming[2].toUpperCase());

  const stockNumber =
    existing[4] !== null && incoming[4] !== null
      ? existing[4] <= incoming[4]
        ? existing[4]
        : incoming[4]
      : (existing[4] ?? incoming[4]);

  const earliest =
    existing[8] !== null && incoming[8] !== null
      ? existing[8] <= incoming[8]
        ? existing[8]
        : incoming[8]
      : (existing[8] ?? incoming[8]);

  const latest =
    existing[9] !== null && incoming[9] !== null
      ? existing[9] >= incoming[9]
        ? existing[9]
        : incoming[9]
      : (existing[9] ?? incoming[9]);

  return [
    year,
    make,
    model,
    existing[3] ?? incoming[3],
    stockNumber,
    existing[5] ?? incoming[5],
    existing[6] ?? incoming[6],
    existing[7] ?? incoming[7],
    earliest,
    latest,
    existing[10] === 1 || incoming[10] === 1 || claimMismatch ? 1 : 0,
  ];
}

export function foldJandjProductsPage(
  acc: JandjAccumulator,
  rawJson: string,
  pageNumber: number,
): JandjFoldResult {
  let envelope: typeof ProductsPageSchema.Type;

  try {
    envelope = decodeProductsPage(rawJson);
  } catch (cause) {
    throw new Error(
      `Invalid JSON on J & J Auto Wrecking products page ${pageNumber}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  if (envelope.products.length > PAGE_SIZE) {
    throw new Error(
      `J & J Auto Wrecking page ${pageNumber} returned ${envelope.products.length} products, exceeding limit=${PAGE_SIZE}.`,
    );
  }

  const next = new Map<string, CompactJandjDonor>(Object.entries(acc));
  let productsWithoutVin = 0;

  for (const product of envelope.products) {
    const tags = product.tags ?? [];
    const rawVin = tagValue(tags, "donor_vehicle.vin_");

    if (rawVin === null) {
      productsWithoutVin += 1;
      continue;
    }

    const vin = rawVin.toUpperCase();

    const year = parseYear(
      tagValue(tags, "donor_vehicle.veh_production_year_") ?? tagValue(tags, "year_"),
    );

    if (inventoryVin(rawVin, year !== null ? String(year) : "") === null) {
      productsWithoutVin += 1;
    }

    const make =
      tagValue(tags, "donor_vehicle.veh_make_", ["donor_vehicle.veh_make_model_"]) ??
      tagValue(tags, "make_", ["make_model_"]) ??
      "";

    const model = tagValue(tags, "donor_vehicle.veh_model_") ?? tagValue(tags, "model_") ?? "";
    const trim = tagValue(tags, "donor_vehicle.veh_submodel_");
    const stockNumber = tagValue(tags, "stock_id_");

    const color =
      tagValue(tags, "donor_vehicle.veh_exterior_color_", [
        "donor_vehicle.veh_exterior_color_code_",
      ]) ?? tagValue(tags, "color_");

    const engine = formatEngineLitres(tagValue(tags, "donor_vehicle.veh_engine_size_litres_"));
    const transmission = tagValue(tags, "donor_vehicle.veh_transmission_type_");
    const listedDate = parseIsoDatePrefix(product.created_at);

    const record: CompactJandjDonor = [
      year,
      make,
      model,
      trim,
      stockNumber,
      color,
      engine,
      transmission,
      listedDate,
      listedDate,
      0,
    ];

    const existing = next.get(vin);
    next.set(vin, existing !== undefined ? mergeCompactDonor(existing, record) : record);
  }

  if (next.size > MAX_DONORS) {
    throw new Error(`J & J Auto Wrecking exceeded ${MAX_DONORS} unique donors.`);
  }

  return {
    productCount: envelope.products.length,
    productsWithoutVin,
    acc: Object.fromEntries(next),
  };
}

export function finalizeJandjDonors(acc: JandjAccumulator): readonly ShopifyDonorRow[] {
  const entries = Object.entries(acc).sort(([vinA, a], [vinB, b]) => {
    const dateA = a[9] ?? "";
    const dateB = b[9] ?? "";

    if (dateA !== dateB) return dateB.localeCompare(dateA);
    const stockA = a[4] ?? "";
    const stockB = b[4] ?? "";

    if (stockA !== stockB) return stockA.localeCompare(stockB);

    return vinA.localeCompare(vinB);
  });

  const usable = (value: string | null | undefined) =>
    shopifyOptionalText(value, {
      placeholders: JANDJ_PLACEHOLDER_RE,
      requireAlnum: true,
      maxLength: 200,
    });

  return entries.map(([vin, d]): ShopifyDonorRow => {
    const stockNumber = usable(d[4]);
    const model = usable(d[2]);
    const make = normalizeCanonicalMake(d[1]);
    const reasons: string[] = [];

    if (d[10] === 1) reasons.push("conflicting-donor-claim");

    if (model === null) reasons.push("missing-model");

    const detailsUrl =
      stockNumber !== null
        ? `${CATALOG_URL}/stock_id_${encodeURIComponent(stockNumber)}`
        : CATALOG_URL;

    return {
      id: vin,
      vin,
      year: d[0] !== null ? String(d[0]) : "",
      make,
      sourceMake: d[1].trim() || null,
      model: model ?? "",
      status: "active",
      reasons,
      detailsUrl,
      imageUrl: null,
      color: usable(d[5]),
      stockNumber,
      availableDate: d[8] ?? d[9],
      engine: usable(d[6]),
      trim: usable(d[3]),
      transmission: usable(d[7]),
      conflictSignature: vin,
    };
  });
}

export const JANDJ_SOURCE = createShopifyProductsAggregateSource<JandjAccumulator>({
  source: "jandj",
  baseUrl: ORIGIN,
  limitsPreset: "shopify-12s",
  requestProfile: "browser",
  pageLimit: PAGE_SIZE,
  maxPages: MAX_PAGES,
  pageUrl: (page) => `${ORIGIN}/products.json?limit=${PAGE_SIZE}&page=${page}`,
  pageDeferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
  maxMissingVinRatio: { minProducts: 100, maxRatio: 0.05 },
  validation: {
    requireVinCheckDigit: true,
    minYear: 1900,
    useFetchedMaxYear: true,
    strictAlphaMakeModel: false,
    includeSourceMake: true,
  },
  yard: {
    code: "marshallville",
    name: "J & J Auto Wrecking",
    operator: "J & J Auto Wrecking",
    address: "8558 Black Diamond Rd",
    city: "Marshallville",
    state: "OH",
    stateName: "Ohio",
    postalCode: "44645",
    phone: "614-942-5664",
    email: "info@jnjoh.com",
    websiteUrl: `${ORIGIN}/`,
    lat: 40.90414,
    lng: -81.6876,
    initialMinimumCount: 300,
  },
  initialAcc: () => ({}),
  foldPage: foldJandjProductsPage,
  finalizeAcc: finalizeJandjDonors,
});
