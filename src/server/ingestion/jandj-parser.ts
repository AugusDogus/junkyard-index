import { z } from "zod";
import { JANDJ_PAGE_SIZE } from "./jandj-yard-metadata";

export const JandjDonorRecordSchema = z
  .object({
    vin: z.string().min(1).max(64),
    year: z.number().int().min(1900).max(2100).nullable(),
    make: z.string().max(120),
    model: z.string().max(160),
    trim: z.string().max(120).nullable(),
    stockNumber: z.string().max(64).nullable(),
    color: z.string().max(120).nullable(),
    engine: z.string().max(120).nullable(),
    transmission: z.string().max(120).nullable(),
    earliestListedDate: z.string().max(32).nullable(),
    latestListedDate: z.string().max(32).nullable(),
    conflictingClaim: z.boolean(),
  })
  .strict();

export type JandjDonorRecord = z.infer<typeof JandjDonorRecordSchema>;

const shopifyProductSchema = z.object({
  id: z.number().int().positive(),
  created_at: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

const shopifyProductsPageSchema = z.object({
  products: z.array(shopifyProductSchema),
});

export interface ParsedJandjProductsPage {
  productCount: number;
  productsWithoutVin: number;
  donors: JandjDonorRecord[];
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
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  if (!match?.[1]) return null;
  const iso = match[1];
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

function formatEngineLitres(rawLitres: string | null): string | null {
  if (!rawLitres) return null;
  const trimmed = rawLitres.trim();
  if (!trimmed) return null;
  if (/l$/i.test(trimmed)) return trimmed.toUpperCase();
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > 25) return null;
  return Number.isInteger(num) ? `${num}.0L` : `${num}L`;
}

function parseYear(raw: string | null): number | null {
  if (!raw || !/^\d{4}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1900 && n <= 2100 ? n : null;
}

function mergeDonorRecord(
  existing: JandjDonorRecord,
  incoming: JandjDonorRecord,
): JandjDonorRecord {
  const year = existing.year ?? incoming.year;
  const make = existing.make || incoming.make;
  const model = existing.model || incoming.model;
  const claimMismatch =
    (existing.year !== null &&
      incoming.year !== null &&
      existing.year !== incoming.year) ||
    (existing.make !== "" &&
      incoming.make !== "" &&
      existing.make.toUpperCase() !== incoming.make.toUpperCase()) ||
    (existing.model !== "" &&
      incoming.model !== "" &&
      existing.model.toUpperCase() !== incoming.model.toUpperCase());

  const earliestListedDate =
    existing.earliestListedDate && incoming.earliestListedDate
      ? existing.earliestListedDate <= incoming.earliestListedDate
        ? existing.earliestListedDate
        : incoming.earliestListedDate
      : (existing.earliestListedDate ?? incoming.earliestListedDate);

  const latestListedDate =
    existing.latestListedDate && incoming.latestListedDate
      ? existing.latestListedDate >= incoming.latestListedDate
        ? existing.latestListedDate
        : incoming.latestListedDate
      : (existing.latestListedDate ?? incoming.latestListedDate);

  // Deterministically keep the lexicographically smallest non-null stock when multiple exist.
  const stockNumber =
    existing.stockNumber && incoming.stockNumber
      ? existing.stockNumber <= incoming.stockNumber
        ? existing.stockNumber
        : incoming.stockNumber
      : (existing.stockNumber ?? incoming.stockNumber);

  return {
    vin: existing.vin,
    year,
    make,
    model,
    trim: existing.trim ?? incoming.trim,
    stockNumber,
    color: existing.color ?? incoming.color,
    engine: existing.engine ?? incoming.engine,
    transmission: existing.transmission ?? incoming.transmission,
    earliestListedDate,
    latestListedDate,
    conflictingClaim:
      existing.conflictingClaim || incoming.conflictingClaim || claimMismatch,
  };
}

export function mergeJandjDonorRecords(
  existing: readonly JandjDonorRecord[],
  incoming: readonly JandjDonorRecord[],
): JandjDonorRecord[] {
  const byVin = new Map<string, JandjDonorRecord>();
  for (const donor of existing) {
    const prior = byVin.get(donor.vin);
    byVin.set(donor.vin, prior ? mergeDonorRecord(prior, donor) : donor);
  }
  for (const donor of incoming) {
    const prior = byVin.get(donor.vin);
    byVin.set(donor.vin, prior ? mergeDonorRecord(prior, donor) : donor);
  }
  return [...byVin.values()];
}

export function parseJandjProductsPage(
  rawJson: string,
  pageNumber: number,
): ParsedJandjProductsPage {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch (cause) {
    throw new Error(
      `Invalid JSON on J & J Auto Wrecking products page ${pageNumber}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const envelope = shopifyProductsPageSchema.parse(parsedJson);
  if (envelope.products.length > JANDJ_PAGE_SIZE) {
    throw new Error(
      `J & J Auto Wrecking page ${pageNumber} returned ${envelope.products.length} products, exceeding limit=${JANDJ_PAGE_SIZE}`,
    );
  }

  let productsWithoutVin = 0;
  const pageDonors = new Map<string, JandjDonorRecord>();

  for (const product of envelope.products) {
    const tags = product.tags ?? [];
    const rawVin = tagValue(tags, "donor_vehicle.vin_");
    if (!rawVin) {
      productsWithoutVin++;
      continue;
    }
    const vin = rawVin.toUpperCase();
    const year = parseYear(
      tagValue(tags, "donor_vehicle.veh_production_year_") ??
        tagValue(tags, "year_"),
    );
    const make =
      tagValue(tags, "donor_vehicle.veh_make_", [
        "donor_vehicle.veh_make_model_",
      ]) ??
      tagValue(tags, "make_", ["make_model_"]) ??
      "";
    const model =
      tagValue(tags, "donor_vehicle.veh_model_") ??
      tagValue(tags, "model_") ??
      "";
    const trim = tagValue(tags, "donor_vehicle.veh_submodel_");
    const stockNumber = tagValue(tags, "stock_id_");
    const color =
      tagValue(tags, "donor_vehicle.veh_exterior_color_", [
        "donor_vehicle.veh_exterior_color_code_",
      ]) ?? tagValue(tags, "color_");
    const engine = formatEngineLitres(
      tagValue(tags, "donor_vehicle.veh_engine_size_litres_"),
    );
    const transmission = tagValue(tags, "donor_vehicle.veh_transmission_type_");
    const listedDate = parseIsoDatePrefix(product.created_at);

    const record: JandjDonorRecord = {
      vin,
      year,
      make,
      model,
      trim,
      stockNumber,
      color,
      engine,
      transmission,
      earliestListedDate: listedDate,
      latestListedDate: listedDate,
      conflictingClaim: false,
    };

    const existing = pageDonors.get(vin);
    pageDonors.set(vin, existing ? mergeDonorRecord(existing, record) : record);
  }

  return {
    productCount: envelope.products.length,
    productsWithoutVin,
    donors: [...pageDonors.values()],
  };
}
