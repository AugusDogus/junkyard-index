import {
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  Schema,
  VehicleResult,
  YardService,
  type PageRequest,
  type RawRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import { BYOT_QUERIES } from "../platforms/byot-directory.ts";
import { assertAllowedKeys, decodeJsonBody, decodeJsonOrNull } from "../platforms/json-rest.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const API_ORIGIN = "https://api.byotautoparts.com";
const WEB_ORIGIN = "https://www.byotautoparts.com";
const ARRIVALS_URL = `${API_ORIGIN}/inventory/yard/vehicles/recent-arrivals?limit=5000`;
const IMAGE_PREFIX = "https://storage.googleapis.com/byotautoparts.appspot.com/yard_inventory/";
const SILENT_CAP = 5_000;

const SEARCH_TOP_KEYS = new Set(["search_id", "data"]);
const SEARCH_DATA_KEYS = new Set(["availableVehicles", "compatibleVehicles"]);

interface ByotYardConfig {
  readonly yard: YardDefinition;
  readonly inventoryUrl: string;
  readonly stockPrefix: string;
}

const BYOT_YARD_CONFIGS: readonly ByotYardConfig[] = [
  {
    inventoryUrl: `${WEB_ORIGIN}/locations/waco/inventory/`,
    stockPrefix: "STK",
    yard: {
      code: "1123",
      name: "BYOT Auto Parts Waco",
      operator: "BYOT Auto Parts",
      address: "14401 N. Interstate 35 Frontage Rd",
      city: "Elm Mott",
      state: "TX",
      stateName: "Texas",
      postalCode: "76640",
      lat: 31.6934,
      lng: -97.10259,
      websiteUrl: `${WEB_ORIGIN}/locations/waco/`,
      phone: null,
      email: null,
      service: YardService.resolve("byot", "1123"),
      initialMinimumCount: 428,
    },
  },
  {
    inventoryUrl: `${WEB_ORIGIN}/locations/bryan-college-station/inventory/`,
    stockPrefix: "BCS",
    yard: {
      code: "1183",
      name: "BYOT Auto Parts Bryan",
      operator: "BYOT Auto Parts",
      address: "3738 E State Hwy 21",
      city: "Bryan",
      state: "TX",
      stateName: "Texas",
      postalCode: "77808",
      lat: 30.70017,
      lng: -96.35607,
      websiteUrl: `${WEB_ORIGIN}/locations/bryan-college-station/`,
      phone: null,
      email: null,
      service: YardService.resolve("byot", "1183"),
      initialMinimumCount: 322,
    },
  },
  {
    inventoryUrl: `${WEB_ORIGIN}/locations/beaumont/inventory/`,
    stockPrefix: "BMT",
    yard: {
      code: "1218",
      name: "BYOT Auto Parts Beaumont",
      operator: "BYOT Auto Parts",
      address: "7516 Shady Ln",
      city: "Beaumont",
      state: "TX",
      stateName: "Texas",
      postalCode: "77713",
      lat: 30.058371,
      lng: -94.218987,
      websiteUrl: `${WEB_ORIGIN}/locations/beaumont/`,
      phone: null,
      email: null,
      service: YardService.resolve("byot", "1218"),
      initialMinimumCount: 357,
    },
  },
  {
    inventoryUrl: `${WEB_ORIGIN}/locations/baton-rouge/inventory/`,
    stockPrefix: "BTR",
    yard: {
      code: "1259",
      name: "BYOT Auto Parts Port Allen",
      operator: "BYOT Auto Parts",
      address: "4007 I-10 Frontage Rd",
      city: "Port Allen",
      state: "LA",
      stateName: "Louisiana",
      postalCode: "70767",
      lat: 30.45223,
      lng: -91.28975,
      websiteUrl: `${WEB_ORIGIN}/locations/baton-rouge/`,
      phone: null,
      email: null,
      service: YardService.resolve("byot", "1259"),
      initialMinimumCount: 345,
    },
  },
  {
    inventoryUrl: `${WEB_ORIGIN}/locations/jackson-ms/inventory/`,
    stockPrefix: "JMS",
    yard: {
      code: "1289",
      name: "BYOT Auto Parts Jackson",
      operator: "BYOT Auto Parts",
      address: "908 S Roach St",
      city: "Jackson",
      state: "MS",
      stateName: "Mississippi",
      postalCode: "39201",
      lat: 32.287203,
      lng: -90.188693,
      websiteUrl: `${WEB_ORIGIN}/locations/jackson/`,
      phone: null,
      email: null,
      service: YardService.resolve("byot", "1289"),
      initialMinimumCount: 323,
    },
  },
];

const YARD_CONFIG_BY_CODE = new Map(BYOT_YARD_CONFIGS.map((cfg) => [cfg.yard.code, cfg]));

const optNullStr = Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String)));

const ByotRecordSchema = Schema.Struct({
  VehicleRno: Schema.Int.check(Schema.isGreaterThan(0)),
  StockId: Schema.String,
  VIN: Schema.String,
  Year: Schema.Int,
  Make: Schema.String,
  Model: Schema.String,
  Color: optNullStr,
  Reference: optNullStr,
  YardDtTm: optNullStr,
  YardRow: Schema.optionalKey(
    Schema.UndefinedOr(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  ),
  images: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Array(Schema.String)))),
});

const SearchEnvelopeSchema = Schema.Struct({
  search_id: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  data: Schema.Struct({
    availableVehicles: Schema.Array(Schema.Json),
    compatibleVehicles: Schema.Array(Schema.Json),
  }),
});

const RawByotHintsSchema = Schema.Struct({
  StockId: optNullStr,
  VIN: optNullStr,
  Year: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Number))),
  images: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Array(Schema.Json)))),
});

interface ByotRawRow {
  readonly raw: Schema.Json;
  readonly maxYear: number;
}

type ByotState = {
  readonly arrivalStocksByYard: Readonly<Record<string, readonly string[]>>;
  readonly missingPhotographedByYard: Readonly<Record<string, readonly string[]>>;
};

function yardHeaders(cfg: ByotYardConfig) {
  return {
    "Accept-Language": "en-US,en;q=0.9",
    Referer: cfg.inventoryUrl,
    Origin: WEB_ORIGIN,
    Location: cfg.yard.code,
  };
}

const BYOT_DEFER_SCHEDULE_MS = [300_000, 900_000, 2_100_000, 3_600_000] as const;

function arrivalsRequest(yardIdx: number): PageRequest {
  const cfg = BYOT_YARD_CONFIGS[yardIdx];

  if (cfg === undefined) throw new Error(`BYOT arrival yard index ${yardIdx} out of range.`);

  return {
    key: `b:a:${yardIdx}`,
    kind: "listing",
    url: ARRIVALS_URL,
    expectedMime: "application/json",
    followRedirects: false,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    deferBackoffMs: [...BYOT_DEFER_SCHEDULE_MS],
    extraHeaders: yardHeaders(cfg),
    yardCode: cfg.yard.code,
  };
}

function searchRequest(yardIdx: number, queryIdx: number): PageRequest {
  const cfg = BYOT_YARD_CONFIGS[yardIdx];
  const query = BYOT_QUERIES[queryIdx];

  if (cfg === undefined || query === undefined) {
    throw new Error(`BYOT search index (${yardIdx}, ${queryIdx}) out of range.`);
  }

  const params = new URLSearchParams({
    location: cfg.yard.code,
    make: query.make,
    model: query.model,
    source: "website",
  });

  return {
    key: `b:s:${yardIdx}:${queryIdx}`,
    kind: "listing",
    url: `${API_ORIGIN}/search/vehicles?${params}`,
    expectedMime: "application/json",
    followRedirects: false,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    deferBackoffMs: [...BYOT_DEFER_SCHEDULE_MS],
    extraHeaders: yardHeaders(cfg),
    yardCode: cfg.yard.code,
  };
}

function extractNormalizedStock(raw: Schema.Json): string | null {
  const hints = decodeJsonOrNull(RawByotHintsSchema, raw);
  const stock = hints?.StockId?.trim().toUpperCase();

  return stock !== undefined && stock.length > 0 ? stock : null;
}

function hasImages(raw: Schema.Json): boolean {
  const hints = decodeJsonOrNull(RawByotHintsSchema, raw);

  return hints !== null && (hints.images?.length ?? 0) > 0;
}

function extractRawIdentity(raw: Schema.Json, fallback: string): string {
  const hints = decodeJsonOrNull(RawByotHintsSchema, raw);

  if (hints !== null) {
    const stock = hints.StockId?.trim();

    if (stock && stock.length > 0) return stock;

    const vin = hints.VIN?.trim().toUpperCase();

    if (vin && vin.length > 0) return vin;
  }

  return fallback;
}

export const BYOT_SOURCE: SourceDefinition<ByotRawRow, ByotState> = {
  source: "byot",
  yards: { kind: "static", yards: BYOT_YARD_CONFIGS.map((cfg) => cfg.yard) },
  site: {
    baseUrl: API_ORIGIN,
    platform: "byot",
    transport: "http",
    limits: {
      requestTimeoutMs: documentedOverride(
        45_000,
        "BYOT API endpoints can take up to 45s under load.",
      ),
      maxBodyBytes: documentedOverride(2 * 1024 * 1024, "BYOT legacy 2 MiB JSON response cap."),
      spacingMs: documentedOverride(150, "BYOT legacy 150ms request pacing gap."),
      maxPagesPerChunk: documentedOverride(
        64,
        "BYOT legacy 64 requests per chunk across the 6,695-page daily sweep.",
      ),
    },
  },
  start: () => ({
    pages: BYOT_YARD_CONFIGS.map((_, yardIdx) => arrivalsRequest(yardIdx)),
    initialState: { arrivalStocksByYard: {}, missingPhotographedByYard: {} },
  }),
  read(page, body, ctx) {
    const yardCode = page.yardCode;

    if (yardCode === undefined) {
      throw new Error(`BYOT page "${page.key}" missing yardCode.`);
    }

    const maxYear = new Date(body.fetchedAt).getUTCFullYear() + 1;

    if (page.key.startsWith("b:a:")) {
      const yardIdx = Number(page.key.slice("b:a:".length));

      const records = decodeJsonBody(body, Schema.Array(Schema.Json), `BYOT ${yardCode} arrivals`);

      if (records.length >= SILENT_CAP) {
        throw new Error(
          `BYOT ${yardCode} arrivals reached silent limit (${records.length} >= ${SILENT_CAP}).`,
        );
      }

      const arrivalStockSet = new Set<string>();

      for (const raw of records) {
        const stock = extractNormalizedStock(raw);

        if (stock !== null) arrivalStockSet.add(stock);
      }

      const cars: RawRowObservation<ByotRawRow>[] = records.map((raw, i) => ({
        yardCode,
        identityKey: extractRawIdentity(raw, `a-${yardIdx}-${i}`),
        row: { raw, maxYear },
      }));

      const arrivalStocksByYard = new Map(Object.entries(ctx.state.arrivalStocksByYard));
      arrivalStocksByYard.set(yardCode, [...arrivalStockSet]);

      const missingPhotographedByYard = new Map(
        Object.entries(ctx.state.missingPhotographedByYard),
      );

      missingPhotographedByYard.set(yardCode, []);

      return {
        cars,
        next: [searchRequest(yardIdx, 0)],
        state: {
          arrivalStocksByYard: Object.fromEntries(arrivalStocksByYard),
          missingPhotographedByYard: Object.fromEntries(missingPhotographedByYard),
        },
      };
    }

    const keyParts = page.key.split(":");
    const yardIdx = Number(keyParts[2]);
    const queryIdx = Number(keyParts[3]);
    const searchLabel = `BYOT ${yardCode} search ${queryIdx}`;
    const rawObj = decodeJsonBody(body, Schema.Json, searchLabel);
    const top = assertAllowedKeys(rawObj, SEARCH_TOP_KEYS, searchLabel);
    assertAllowedKeys(top.data ?? null, SEARCH_DATA_KEYS, `${searchLabel} data`);

    const envelope = decodeJsonBody(body, SearchEnvelopeSchema, searchLabel);

    if (
      envelope.data.availableVehicles.length >= SILENT_CAP ||
      envelope.data.compatibleVehicles.length >= SILENT_CAP
    ) {
      throw new Error(`${searchLabel} reached silent limit (${SILENT_CAP}).`);
    }

    const arrivalList = ctx.state.arrivalStocksByYard[yardCode] ?? [];
    const arrivalSet = new Set(arrivalList);
    const missingSet = new Set(ctx.state.missingPhotographedByYard[yardCode] ?? []);
    const cars: RawRowObservation<ByotRawRow>[] = [];

    for (const [i, raw] of envelope.data.availableVehicles.entries()) {
      // The complete arrivals feed owns all photographed vehicles; track any
      // photographed search row absent from arrivals so truncated feeds fail closed.
      if (hasImages(raw)) {
        const stock = extractNormalizedStock(raw);

        if (stock !== null && !arrivalSet.has(stock)) {
          missingSet.add(stock);
        }

        continue;
      }

      cars.push({
        yardCode,
        identityKey: extractRawIdentity(raw, `s-${yardIdx}-${queryIdx}-${i}`),
        row: { raw, maxYear },
      });
    }

    const missingAllowed = Math.max(5, Math.floor(arrivalList.length * 0.05));

    if (missingSet.size > missingAllowed) {
      throw new Error(
        `BYOT ${yardCode} arrivals feed omitted ${missingSet.size} photographed vehicle(s) found in search (arrivals=${arrivalList.length}, tolerance=${missingAllowed}); holding yard.`,
      );
    }

    const hasNextQuery = queryIdx + 1 < BYOT_QUERIES.length;
    const next = hasNextQuery ? [searchRequest(yardIdx, queryIdx + 1)] : [];
    const arrivalStocksByYard = new Map(Object.entries(ctx.state.arrivalStocksByYard));
    const missingPhotographedByYard = new Map(Object.entries(ctx.state.missingPhotographedByYard));

    if (hasNextQuery) {
      missingPhotographedByYard.set(yardCode, [...missingSet]);
    } else {
      arrivalStocksByYard.delete(yardCode);
      missingPhotographedByYard.delete(yardCode);
    }

    return {
      cars,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      next,
      state: {
        arrivalStocksByYard: Object.fromEntries(arrivalStocksByYard),
        missingPhotographedByYard: Object.fromEntries(missingPhotographedByYard),
      },
    };
  },
  toVehicle(entry, yard) {
    const cfg = YARD_CONFIG_BY_CODE.get(yard.code);

    if (cfg === undefined) {
      return VehicleResult.rejected(`Unknown BYOT yard "${yard.code}".`);
    }

    let parsed: typeof ByotRecordSchema.Type;

    try {
      parsed = Schema.decodeUnknownSync(ByotRecordSchema)(entry.raw);
    } catch {
      const hints = decodeJsonOrNull(RawByotHintsSchema, entry.raw);
      const rawVin = hints?.VIN ?? null;
      const rawYear = hints?.Year ?? null;
      const rawStock = hints?.StockId?.trim() ?? null;
      const obsVin = rawVin !== null ? inventoryVin(rawVin, String(rawYear ?? "")) : null;

      return VehicleResult.rejected("Invalid BYOT record schema.", obsVin ?? undefined, {
        stockNumber: rawStock || null,
        partialVin: rawVin,
        year: rawYear,
      });
    }

    const stock = parsed.StockId.trim();
    const rawMake = parsed.Make.trim();
    const model = parsed.Model.trim();
    const rawVin = parsed.VIN.trim();
    const obsVin = inventoryVin(rawVin, String(parsed.Year));
    const vin = inventoryVinWithCheckDigit(rawVin, String(parsed.Year));
    const images = parsed.images ?? [];

    const ctx = {
      stockNumber: stock || null,
      partialVin: rawVin || null,
      year: parsed.Year,
      make: rawMake || null,
      model: model || null,
    };

    if (
      vin === null ||
      parsed.Year < 1886 ||
      parsed.Year > entry.maxYear ||
      rawMake.length === 0 ||
      model.length === 0 ||
      images.length > 20 ||
      !new RegExp(`^${cfg.stockPrefix}\\d+$`, "u").test(stock)
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid BYOT VIN check digit." : "Invalid BYOT stock or YMM.",
        obsVin ?? undefined,
        ctx,
      );
    }

    const dateMs = parsed.YardDtTm ? Date.parse(parsed.YardDtTm) : Number.NaN;
    const availableDate = Number.isFinite(dateMs) ? new Date(dateMs).toISOString() : null;
    const imageUrl = images.find((url) => url.startsWith(IMAGE_PREFIX)) ?? null;

    return VehicleResult.accepted({
      source: "byot",
      vin,
      year: parsed.Year,
      make: normalizeCanonicalMake(rawMake),
      model,
      color: parsed.Color?.trim() || null,
      stockNumber: stock,
      imageUrl,
      availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 31.6934,
      lng: yard.lng ?? -97.10259,
      section: null,
      row: parsed.YardRow === undefined || parsed.YardRow === null ? null : String(parsed.YardRow),
      space: null,
      detailsUrl: cfg.inventoryUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: parsed.Reference?.trim() || null,
      trim: null,
      transmission: null,
    });
  },
};
