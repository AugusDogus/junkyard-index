import {
  documentedOverride,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  Schema,
  VehicleResult,
  YardService,
  type PageRequest,
  type PhotoMirrorRequest,
  type RawRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  assertStableTotal,
  cleanOptionalText,
  decodeJsonBody,
  validateOffsetPage,
} from "../platforms/json-rest.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://www.jacksusedautoparts.com";
const API_URL = `${ORIGIN}/api/v1/vehicles/public-vehicles/`;
const CODE = "cincinnati";
const PAGE_SIZE = 100;
const EXPECTED_YARD_ID = 1;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:T|$)/u;
const CLOUDFRONT_HOST = "d2rrvalurn5cgi.cloudfront.net";

const optStr = Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String)));

const RawYardSchema = Schema.Struct({
  id: Schema.Int,
  name: optStr,
});

const RawLocationSchema = Schema.Struct({
  location_display: optStr,
  slot_code: optStr,
  row: Schema.optionalKey(
    Schema.UndefinedOr(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  ),
});

const RawImageSchema = Schema.Struct({
  image_url: optStr,
});

const RawVehicleSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  stock_number: optStr,
  vin: optStr,
  year: Schema.optionalKey(
    Schema.UndefinedOr(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  ),
  make: optStr,
  model: optStr,
  color: optStr,
  engine_size: optStr,
  transmission: optStr,
  location_display: optStr,
  location: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(RawLocationSchema))),
  current_yard: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(RawYardSchema))),
  date_received: optStr,
  listing_thumbnail: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(RawImageSchema))),
  images: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Array(RawImageSchema)))),
});

const ApiEnvelopeSchema = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  next: Schema.NullOr(Schema.String),
  previous: Schema.NullOr(Schema.String),
  results: Schema.Array(RawVehicleSchema),
});

interface JacksusedRow {
  readonly id: string;
  readonly detailsUrl: string;
  readonly stockNumber: string | null;
  readonly vin: string | null;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly maxYear: number;
}

type JacksusedState = {
  readonly expectedTotal: number | null;
  readonly seenIds: readonly string[];
  readonly seenVins: readonly string[];
  readonly repeatedVinCount: number;
};

const JACKSUSED_DEFER_SCHEDULE_MS = [300_000, 900_000, 2_100_000, 3_600_000] as const;

const JACKSUSED_YARD: YardDefinition = {
  code: CODE,
  name: "Jack's Used Auto Parts",
  operator: "Jack's Used Auto Parts",
  address: "4500 Kellogg Ave",
  city: "Cincinnati",
  state: "OH",
  stateName: "Ohio",
  postalCode: "45226",
  lat: 39.097362,
  lng: -84.430196,
  websiteUrl: `${ORIGIN}/`,
  phone: "513-321-7775",
  email: null,
  service: YardService.resolve("jacksused", CODE),
  initialMinimumCount: 298,
};

function pageRequest(page: number): PageRequest {
  return {
    key: `ju:p:${page}`,
    kind: "listing",
    url: `${API_URL}?page=${page}&page_size=${PAGE_SIZE}`,
    expectedMime: "application/json",
    followRedirects: false,
    deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
    deferBackoffMs: [...JACKSUSED_DEFER_SCHEDULE_MS],
    extraHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
    },
    yardCode: CODE,
  };
}

function trimBounded(value: string | number | null | undefined, maxLen: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).replace(/\s+/gu, " ").trim();

  if (trimmed.length === 0) return null;

  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trim() : trimmed;
}

const isNum = Schema.is(Schema.Number);
const isStr = Schema.is(Schema.String);

function parseYear(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const parsed = isNum(raw) ? raw : Number(raw.trim());

  return Number.isInteger(parsed) ? parsed : null;
}

function parseAvailableDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = DATE_PREFIX_RE.exec(raw.trim());
  const ymd = match?.[1];

  if (ymd === undefined) return null;

  return Number.isFinite(Date.parse(`${ymd}T00:00:00Z`)) ? ymd : null;
}

function usable(value: string | null | undefined): string | null {
  const cleaned = cleanOptionalText(value, 200);

  return cleaned !== null && /[A-Z0-9]/iu.test(cleaned) ? cleaned : null;
}

function formatColor(raw: string | null): string | null {
  const value = usable(raw);

  return value !== null ? value.replace(/\b[a-z]/gu, (ch) => ch.toUpperCase()) : null;
}

function resolveAcceptedVin(row: JacksusedRow): string | null {
  if (
    row.vin === null ||
    row.year === null ||
    !Number.isInteger(row.year) ||
    row.year < 1886 ||
    row.year > row.maxYear
  ) {
    return null;
  }

  const vin = inventoryVinWithCheckDigit(row.vin, String(row.year));

  if (vin === null || /^([A-Z0-9])\1+$/u.test(vin)) return null;

  const rawMake = usable(row.make);
  const make = rawMake !== null ? normalizeCanonicalMake(rawMake) : "";
  const model = usable(row.model);

  return make.length > 0 && model !== null ? vin : null;
}

function extractPhotoMirror(item: typeof RawVehicleSchema.Type): PhotoMirrorRequest | undefined {
  const candidate =
    item.listing_thumbnail?.image_url?.trim() ??
    item.images
      ?.find((img) => isStr(img.image_url) && img.image_url.trim().length > 0)
      ?.image_url?.trim() ??
    null;

  if (candidate === null || candidate.length === 0) return undefined;
  const url = URL.parse(candidate);

  if (
    url === null ||
    url.protocol !== "https:" ||
    url.hostname !== CLOUDFRONT_HOST ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    return undefined;
  }

  return { sourceUrl: url.href };
}

export const JACKSUSED_SOURCE: SourceDefinition<JacksusedRow, JacksusedState> = {
  source: "jacksused",
  yards: { kind: "static", yards: [JACKSUSED_YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "jacksused",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      requestTimeoutMs: documentedOverride(
        25_000,
        "Jack's Used Auto Parts legacy 25s request deadline.",
      ),
      spacingMs: documentedOverride(1_200, "Jack's Used Auto Parts legacy 1.2s request spacing."),
      maxPagesPerChunk: documentedOverride(
        6,
        "Each 100-car page is ~2 MiB of signed CloudFront URLs; 6 pages stays under the 14.5 MiB recorder cap.",
      ),
    },
  },
  start: () => ({
    pages: [pageRequest(1)],
    initialState: { expectedTotal: null, seenIds: [], seenVins: [], repeatedVinCount: 0 },
  }),
  read(page, body, ctx) {
    const pageNum = Number(page.key.slice("ju:p:".length));

    const envelope = decodeJsonBody(
      body,
      ApiEnvelopeSchema,
      `Jack's Used Auto Parts page ${pageNum}`,
    );

    const total = assertStableTotal(
      ctx.state.expectedTotal,
      envelope.count,
      `Jack's Used Auto Parts page ${pageNum}`,
    );

    const { totalPages } = validateOffsetPage({
      page: pageNum,
      pageSize: PAGE_SIZE,
      total,
      itemCount: envelope.results.length,
      hasNext: envelope.next !== null,
      context: "Jack's Used Auto Parts",
    });

    const seenIds = new Set(ctx.state.seenIds);
    const seenVins = new Set(ctx.state.seenVins);
    let repeatedVinCount = ctx.state.repeatedVinCount;
    const maxYear = new Date(body.fetchedAt).getUTCFullYear() + 1;
    const cars: RawRowObservation<JacksusedRow>[] = [];

    for (const item of envelope.results) {
      if (item.current_yard !== null && item.current_yard !== undefined) {
        if (item.current_yard.id !== EXPECTED_YARD_ID) {
          throw new Error(
            `Jack's Used Auto Parts vehicle ${item.id} reported unexpected yard id ${item.current_yard.id}.`,
          );
        }
      }

      const id = item.id.trim().toLowerCase();

      if (!UUID_RE.test(id)) {
        throw new Error(`Jack's Used Auto Parts vehicle id "${item.id}" is not a valid UUID.`);
      }

      if (seenIds.has(id)) {
        throw new Error(`Jack's Used Auto Parts page ${pageNum} repeated vehicle id "${id}".`);
      }

      seenIds.add(id);

      const rowText =
        trimBounded(item.location_display, 80) ??
        trimBounded(item.location?.location_display, 80) ??
        trimBounded(item.location?.slot_code, 80) ??
        trimBounded(item.location?.row, 80);

      const stockNumber = trimBounded(item.stock_number, 80);
      const rawVin = trimBounded(item.vin, 80);
      const year = parseYear(item.year);
      const photoMirror = extractPhotoMirror(item);

      const row: JacksusedRow = {
        id,
        detailsUrl: `${ORIGIN}/inventory/?vehicle=${id}`,
        stockNumber,
        vin: rawVin,
        year,
        make: trimBounded(item.make, 120),
        model: trimBounded(item.model, 160),
        color: trimBounded(item.color, 80),
        engine: trimBounded(item.engine_size, 120),
        transmission: trimBounded(item.transmission, 120),
        row: rowText,
        availableDate: parseAvailableDate(item.date_received),
        maxYear,
      };

      const acceptedVin = resolveAcceptedVin(row);

      if (acceptedVin !== null) {
        if (seenVins.has(acceptedVin)) {
          repeatedVinCount += 1;
        } else {
          seenVins.add(acceptedVin);
        }
      }

      cars.push({
        yardCode: CODE,
        identityKey: id,
        row,
        photoMirror,
      });
    }

    const isFinal = pageNum >= totalPages;
    const next = isFinal ? [] : [pageRequest(pageNum + 1)];

    return {
      cars,
      next,
      claimedTotal: isFinal
        ? { scope: "yard", count: Math.max(0, total - repeatedVinCount) }
        : undefined,
      state: {
        expectedTotal: total,
        seenIds: isFinal ? [] : [...seenIds],
        seenVins: isFinal ? [] : [...seenVins],
        repeatedVinCount,
      },
    };
  },
  toVehicle(row, yard) {
    const rawYear = row.year !== null ? String(row.year) : "";

    const vin =
      row.vin !== null && rawYear.length > 0 ? inventoryVinWithCheckDigit(row.vin, rawYear) : null;

    const rawMake = usable(row.make);
    const make = rawMake !== null ? normalizeCanonicalMake(rawMake) : "";
    const model = usable(row.model);

    const ctx = {
      stockNumber: usable(row.stockNumber),
      partialVin: row.vin,
      year: row.year,
      make: make || null,
      model,
    };

    if (
      vin === null ||
      /^([A-Z0-9])\1+$/u.test(vin) ||
      row.year === null ||
      !Number.isInteger(row.year) ||
      row.year < 1886 ||
      row.year > row.maxYear ||
      make.length === 0 ||
      model === null
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN check digit." : "Invalid YMM.",
        vin ?? undefined,
        ctx,
      );
    }

    return VehicleResult.accepted({
      source: "jacksused",
      vin,
      year: row.year,
      make,
      model,
      sourceMake: rawMake,
      color: formatColor(row.color),
      stockNumber: usable(row.stockNumber),
      imageUrl: null,
      availableDate: row.availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 39.097362,
      lng: yard.lng ?? -84.430196,
      section: null,
      row: usable(row.row),
      space: null,
      detailsUrl: row.detailsUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: usable(row.engine),
      trim: null,
      transmission: usable(row.transmission),
    });
  },
};
