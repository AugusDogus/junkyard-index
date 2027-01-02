import * as Engine from "../engine/public.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://upullitdavie.com";
const CODE = "UPULLIT-DAVIE";
const MAX_CATALOG_PAGES = 2_000;

const PositiveInt = Engine.Schema.Int.check(Engine.Schema.isGreaterThanOrEqualTo(1));
const NonNegativeInt = Engine.Schema.Int.check(Engine.Schema.isGreaterThanOrEqualTo(0));

const UpullitDavieVehicleSchema = Engine.Schema.Struct({
  id: Engine.Schema.String,
  stockNumber: Engine.Schema.NullOr(Engine.Schema.String),
  vin: Engine.Schema.String,
  year: Engine.Schema.Number,
  make: Engine.Schema.String,
  model: Engine.Schema.String,
  trim: Engine.Schema.NullOr(Engine.Schema.String),
  color: Engine.Schema.NullOr(Engine.Schema.String),
  engine: Engine.Schema.NullOr(Engine.Schema.String),
  transmission: Engine.Schema.NullOr(Engine.Schema.String),
  dateArrived: Engine.Schema.NullOr(Engine.Schema.String),
  row: Engine.Schema.NullOr(Engine.Schema.String),
  space: Engine.Schema.NullOr(Engine.Schema.String),
  imageUrl: Engine.Schema.NullOr(Engine.Schema.String),
});

export type UpullitDavieRow = typeof UpullitDavieVehicleSchema.Type;

const UpullitDaviePageSchema = Engine.Schema.Struct({
  vehicles: Engine.Schema.Array(UpullitDavieVehicleSchema),
  totalCount: NonNegativeInt,
  page: PositiveInt,
  pageSize: PositiveInt,
  totalPages: PositiveInt,
});

const decodePage = Engine.Schema.decodeUnknownSync(UpullitDaviePageSchema);

type UpullitDavieState = {
  readonly totalPages: number;
  readonly totalCount: number;
  readonly pageSize: number;
  readonly seenKeys: readonly string[];
  readonly duplicateCount: number;
} | null;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "U Pull It Davie",
  operator: "U Pull It Davie",
  address: null,
  city: "Davie",
  state: "FL",
  stateName: "Florida",
  postalCode: null,
  lat: 26.0696,
  lng: -80.2437,
  websiteUrl: `${ORIGIN}/`,
  phone: null,
  email: null,
  service: Engine.YardService.resolve("upullitdavie", CODE),
  initialMinimumCount: 250,
};

function normalizeOptional(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";

  return trimmed.length > 0 ? trimmed : null;
}

function normalizeDate(value: string | null): string | null {
  if (value === null || value.trim().length === 0) return null;
  const parsed = new Date(value);

  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function searchPageRequest(pageNumber: number): Engine.PageRequest {
  return {
    key: `upullitdavie:page:${pageNumber}`,
    kind: "listing",
    url: `${ORIGIN}/api/inventory/search?page=${encodeURIComponent(String(pageNumber))}`,
    expectedMime: "application/json",
    extraHeaders: { Accept: "application/json" },
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    yardCode: CODE,
  };
}

function parseExpectedPage(key: string): number {
  const match = /^upullitdavie:page:(\d+)$/u.exec(key);
  const page = match !== null ? Number(match[1]) : 0;

  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error(`Invalid U Pull It Davie page key "${key}".`);
  }

  return page;
}

export const UPULLITDAVIE_SOURCE: Engine.SourceDefinition<UpullitDavieRow, UpullitDavieState> = {
  source: "upullitdavie",
  identityMode: "vin-or-yard-id",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "upullitdavie",
    transport: "browser",
    sessionBootstrap: { url: `${ORIGIN}/inventory`, acceptStatuses: [200] },
    limits: {
      spacingMs: {
        value: 250,
        reason: "U Pull It Davie same-origin in-page JSON API pagination pacing.",
      },
      maxPagesPerChunk: {
        value: 40,
        reason: "U Pull It Davie ~120 small JSON pages complete cleanly in 3 chunks.",
      },
    },
  },
  start: () => ({ pages: [searchPageRequest(1)], initialState: null }),
  read(page, body, { state }) {
    const expectedPage = parseExpectedPage(page.key);
    let parsedJson: unknown;

    try {
      parsedJson = JSON.parse(body.body);
    } catch (cause) {
      throw new Error(
        `U Pull It Davie page ${expectedPage} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    const parsed = decodePage(parsedJson);

    if (parsed.totalPages > MAX_CATALOG_PAGES) {
      throw new Error(
        `U Pull It Davie exceeded maximum catalog size of ${MAX_CATALOG_PAGES} pages.`,
      );
    }

    if (parsed.totalCount === 0) {
      throw new Error("U Pull It Davie returned an empty inventory catalog.");
    }

    if (Math.ceil(parsed.totalCount / parsed.pageSize) !== parsed.totalPages) {
      throw new Error(
        `U Pull It Davie returned inconsistent pagination metadata: ${parsed.totalCount} records at ${parsed.pageSize}/page != ${parsed.totalPages} pages.`,
      );
    }

    const catalog = state ?? {
      totalPages: parsed.totalPages,
      totalCount: parsed.totalCount,
      pageSize: parsed.pageSize,
      seenKeys: [],
      duplicateCount: 0,
    };

    if (parsed.page !== expectedPage) {
      throw new Error(
        `U Pull It Davie returned page ${parsed.page} when page ${expectedPage} was requested.`,
      );
    }

    if (
      parsed.totalPages !== catalog.totalPages ||
      parsed.totalCount !== catalog.totalCount ||
      parsed.pageSize !== catalog.pageSize
    ) {
      throw new Error(
        `U Pull It Davie pagination drifted during crawl: expected (${catalog.totalPages} pages, ${catalog.totalCount} total, ${catalog.pageSize}/page), got (${parsed.totalPages}, ${parsed.totalCount}, ${parsed.pageSize}).`,
      );
    }

    const expectedPageCount = Math.min(
      catalog.pageSize,
      catalog.totalCount - (parsed.page - 1) * catalog.pageSize,
    );

    if (parsed.vehicles.length !== expectedPageCount) {
      throw new Error(
        `U Pull It Davie page ${parsed.page} returned ${parsed.vehicles.length} records; expected ${expectedPageCount}.`,
      );
    }

    const seen = new Set(catalog.seenKeys);
    const nextSeen = [...catalog.seenKeys];
    let duplicateCount = catalog.duplicateCount;

    const cars: Engine.RawRowObservation<UpullitDavieRow>[] = parsed.vehicles.map((row) => {
      const rawVin = row.vin.trim().toUpperCase();

      const canonicalVin = Number.isInteger(row.year)
        ? Engine.inventoryVin(rawVin, String(row.year))
        : null;

      const stock = normalizeOptional(row.stockNumber);
      const dedupeKey = canonicalVin ?? (stock !== null ? `stk:${stock.toUpperCase()}` : null);

      if (dedupeKey !== null) {
        if (seen.has(dedupeKey)) {
          duplicateCount += 1;
        } else {
          seen.add(dedupeKey);
          nextSeen.push(dedupeKey);
        }
      }

      return {
        yardCode: CODE,
        identityKey: rawVin || stock || row.id,
        row,
      };
    });

    const isFinalPage = expectedPage === catalog.totalPages;

    const next =
      expectedPage === 1
        ? Array.from({ length: Math.max(0, catalog.totalPages - 1) }, (_, idx) =>
            searchPageRequest(idx + 2),
          )
        : undefined;

    return {
      cars,
      next,
      claimedTotal: isFinalPage
        ? { scope: "yard", count: Math.max(0, catalog.totalCount - duplicateCount) }
        : undefined,
      state: {
        totalPages: catalog.totalPages,
        totalCount: catalog.totalCount,
        pageSize: catalog.pageSize,
        seenKeys: isFinalPage ? [] : nextSeen,
        duplicateCount,
      },
    };
  },
  toVehicle(row, yard) {
    const rawVin = row.vin.trim().toUpperCase();
    const model = row.model.trim();
    const stockNumber = normalizeOptional(row.stockNumber);

    if (rawVin.length === 0 || model.length === 0 || !Number.isInteger(row.year) || row.year <= 0) {
      return Engine.VehicleResult.rejected(
        "Missing required VIN, year, or model.",
        Engine.inventoryVin(rawVin, String(row.year)) ?? undefined,
        {
          stockNumber,
          partialVin: rawVin || null,
          year: Number.isInteger(row.year) ? row.year : null,
          make: row.make.trim() || null,
          model: model || null,
        },
      );
    }

    const detailsUrl = new URL("/inventory", ORIGIN);
    detailsUrl.searchParams.set("q", rawVin);

    return Engine.VehicleResult.accepted({
      source: "upullitdavie",
      vin: rawVin,
      year: row.year,
      make: Engine.normalizeCanonicalMake(row.make),
      model,
      color: Engine.normalizeCanonicalColor(row.color),
      stockNumber,
      imageUrl: normalizeOptional(row.imageUrl),
      availableDate: normalizeDate(row.dateArrived),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 26.0696,
      lng: yard.lng ?? YARD.lng ?? -80.2437,
      section: null,
      row: normalizeOptional(row.row),
      space: normalizeOptional(row.space),
      detailsUrl: detailsUrl.toString(),
      partsUrl: `${ORIGIN}/parts`,
      pricesUrl: `${ORIGIN}/prices`,
      engine: normalizeOptional(row.engine),
      trim: normalizeOptional(row.trim),
      transmission: normalizeOptional(row.transmission),
    });
  },
};
