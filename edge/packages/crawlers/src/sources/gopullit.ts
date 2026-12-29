import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalMake,
  type PageRequest,
  type RawRowObservation,
  type SourceDefinition,
} from "../engine/public.ts";
import { buildWpYard, validateWpPhotoUrl } from "../platforms/wp-html.ts";

const ORIGIN = "https://gopullit.com";
const PAGE_SIZE = 10;
const MAX_CATALOG_PAGES = 5_000;
const MAX_INCOMPLETE_RATIO = 0.1;
const REQUIRED_TRAILING_EMPTY_PAGES = 3;
const MIN_PRIOR_TOTAL_FOR_EOF_GUARD = 100;
const MIN_PRIOR_RETENTION_RATIO = 0.85;

const YARDS = [
  buildWpYard({
    source: "gopullit",
    code: "GPI-JAX",
    name: "GO Pull-It - Jacksonville",
    operator: "GO Pull-It",
    address: null,
    city: "Jacksonville",
    state: "FL",
    postalCode: null,
    phone: null,
    email: null,
    lat: 30.33728017477757,
    lng: -81.7722659236203,
    websiteUrl: null,
    initialMinimumCount: 228,
  }),
  buildWpYard({
    source: "gopullit",
    code: "GPI-ATL-EAST",
    name: "GO Pull-It - Atlanta East",
    operator: "GO Pull-It",
    address: null,
    city: "Norcross",
    state: "GA",
    postalCode: null,
    phone: null,
    email: null,
    lat: 33.96350977319068,
    lng: -84.18264502350434,
    websiteUrl: null,
    initialMinimumCount: 98,
  }),
  buildWpYard({
    source: "gopullit",
    code: "GPI-GAINESVILLE",
    name: "GO Pull-It - Gainesville",
    operator: "GO Pull-It",
    address: null,
    city: "Gainesville",
    state: "GA",
    postalCode: null,
    phone: null,
    email: null,
    lat: 34.2778019,
    lng: -83.78331,
    websiteUrl: null,
    initialMinimumCount: 82,
  }),
  buildWpYard({
    source: "gopullit",
    code: "GPI-TALLAHASSEE",
    name: "GO Pull-It - Tallahassee",
    operator: "GO Pull-It",
    address: null,
    city: "Tallahassee",
    state: "FL",
    postalCode: null,
    phone: null,
    email: null,
    lat: 30.3883447,
    lng: -84.2765836,
    websiteUrl: null,
    initialMinimumCount: 92,
  }),
] as const;

const GalleryImageSchema = Schema.Struct({
  thumbnail: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  full: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
});

const InventoryRecordSchema = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  created_at: Schema.String,
  gallery: Schema.optionalKey(Schema.UndefinedOr(Schema.Array(GalleryImageSchema))),
  location: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  make: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  model: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  vin: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  yardCity: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  yardDate: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  yardState: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  year: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
});

const decodeInventoryPage = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(InventoryRecordSchema)),
);

type PendingEof =
  | { readonly kind: "after-short"; readonly page: number; readonly emptySeen: number }
  | { readonly kind: "after-empty"; readonly page: number; readonly emptySeen: number };

type GopullitState = {
  readonly recordsProcessed: number;
  readonly recordsSkipped: number;
  readonly pendingEof: PendingEof | null;
};

export interface GopullitRow {
  readonly id: number;
  readonly yardCode: string;
  readonly title: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly year: string;
  readonly yardDate: string;
  readonly row: string | null;
  readonly imageUrl: string | null;
}

function pageRequest(page: number): PageRequest {
  return {
    key: `gopullit:page:${page}`,
    kind: "listing",
    url: `${ORIGIN}/wp-json/apppresser/v1/inventory?page=${page}`,
    expectedMime: "application/json",
    followRedirects: false,
    extraHeaders: { Referer: `${ORIGIN}/inventory/` },
  };
}

function hasText(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.trim().length > 0;
}

function parseYardDate(raw: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{2})$/u.exec(raw.trim());

  if (match === null) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  const year = 2000 + Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString()
    : null;
}

function selectGalleryPhoto(
  gallery: readonly (typeof GalleryImageSchema.Type)[] | undefined,
): string | null {
  for (const image of gallery ?? []) {
    for (const candidate of [image.full, image.thumbnail]) {
      const valid = validateWpPhotoUrl(
        candidate,
        ["gopullit.com", "www.gopullit.com"],
        /\.(?:jpe?g|png|webp)$/iu,
        { rejectPlaceholders: true },
      );

      if (valid !== null) return valid;
    }
  }

  return null;
}

export const GOPULLIT_SOURCE: SourceDefinition<GopullitRow, GopullitState> = {
  source: "gopullit",
  identityMode: "vin-or-yard-id",
  yards: { kind: "static", yards: YARDS },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-apppresser",
    transport: "http",
    limits: {
      spacingMs: documentedOverride(
        1_250,
        "GO Pull-It rate-limits past 64 req/min; preserve 1.25s spacing.",
      ),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [pageRequest(1)],
    initialState: { recordsProcessed: 0, recordsSkipped: 0, pendingEof: null },
  }),
  read(page, body, ctx) {
    const pageNum = Number(page.key.split(":").at(-1) ?? "0");
    const records = decodeInventoryPage(body.body);

    if (records.length > PAGE_SIZE) {
      throw new Error(
        `GO Pull-It page ${pageNum} exceeded expected ${PAGE_SIZE}-record page size (${records.length}).`,
      );
    }

    if (ctx.state.pendingEof !== null) {
      if (records.length > 0) {
        const label = ctx.state.pendingEof.kind === "after-short" ? "short" : "empty";

        throw new Error(
          `GO Pull-It returned ${records.length} records on page ${pageNum} after ${label} page ${ctx.state.pendingEof.page}.`,
        );
      }

      const emptySeen = ctx.state.pendingEof.emptySeen + 1;

      if (emptySeen < REQUIRED_TRAILING_EMPTY_PAGES) {
        return {
          cars: [],
          empty: { kind: "confirmed-empty" },
          next: [pageRequest(pageNum + 1)],
          state: {
            ...ctx.state,
            pendingEof: { ...ctx.state.pendingEof, emptySeen },
          },
        };
      }

      if (ctx.state.recordsProcessed === 0) {
        throw new Error("GO Pull-It returned an empty inventory catalog.");
      }

      if (ctx.state.recordsSkipped / ctx.state.recordsProcessed > MAX_INCOMPLETE_RATIO) {
        throw new Error(
          `GO Pull-It skipped ${ctx.state.recordsSkipped} incomplete records out of ${ctx.state.recordsProcessed} (>10%).`,
        );
      }

      const priorTotal = [...(ctx.priorRun?.priorCountsByYard.values() ?? [])].reduce(
        (sum, count) => sum + count,
        0,
      );

      const validRecords = ctx.state.recordsProcessed - ctx.state.recordsSkipped;

      if (
        priorTotal >= MIN_PRIOR_TOTAL_FOR_EOF_GUARD &&
        validRecords < priorTotal * MIN_PRIOR_RETENTION_RATIO
      ) {
        throw new Error(
          `GO Pull-It terminated early after page ${ctx.state.pendingEof.page} with ${validRecords} records against ${priorTotal} prior live vehicles (>15% drop).`,
        );
      }

      return {
        cars: [],
        empty: { kind: "confirmed-empty" },
        state: {
          ...ctx.state,
          pendingEof: { ...ctx.state.pendingEof, emptySeen },
        },
      };
    }

    if (pageNum === 1 && records.length === 0) {
      throw new Error("GO Pull-It returned an empty inventory catalog on page 1.");
    }

    if (records.length === 0) {
      return {
        cars: [],
        empty: { kind: "confirmed-empty" },
        next: [pageRequest(pageNum + 1)],
        state: {
          recordsProcessed: ctx.state.recordsProcessed,
          recordsSkipped: ctx.state.recordsSkipped,
          pendingEof: { kind: "after-empty", page: pageNum, emptySeen: 1 },
        },
      };
    }

    const recordsProcessed = ctx.state.recordsProcessed + records.length;
    let recordsSkipped = ctx.state.recordsSkipped;
    const cars: RawRowObservation<GopullitRow>[] = [];

    for (const record of records) {
      if (
        !hasText(record.make) ||
        !hasText(record.model) ||
        !hasText(record.vin) ||
        !hasText(record.yardCity) ||
        !hasText(record.yardDate) ||
        !hasText(record.yardState) ||
        !hasText(record.year)
      ) {
        recordsSkipped += 1;
        continue;
      }

      const city = record.yardCity.trim().toUpperCase();
      const stateAbbr = record.yardState.trim().toUpperCase();

      const yard = YARDS.find((y) => y.city.toUpperCase() === city && y.state === stateAbbr);

      if (yard === undefined) {
        throw new Error(
          `GO Pull-It record ${record.id} returned unknown yard ${record.yardCity.trim()}, ${record.yardState.trim()}.`,
        );
      }

      const vinUpper = record.vin.trim().toUpperCase();
      const yearNum = Number.parseInt(record.year, 10);

      if (vinUpper.length === 0 || !Number.isInteger(yearNum) || yearNum <= 0) {
        throw new Error(`GO Pull-It record ${record.id} contained invalid vehicle metadata.`);
      }

      const rowLabel = record.location?.trim() ?? "";
      const titleTrimmed = record.title.trim();

      cars.push({
        yardCode: yard.code,
        identityKey: titleTrimmed.length > 0 ? titleTrimmed : vinUpper,
        row: {
          id: record.id,
          yardCode: yard.code,
          title: titleTrimmed,
          make: record.make,
          model: record.model.trim(),
          vin: vinUpper,
          year: record.year,
          yardDate: record.yardDate,
          row: rowLabel.length > 0 ? rowLabel : null,
          imageUrl: selectGalleryPhoto(record.gallery),
        },
      });
    }

    if (records.length < PAGE_SIZE) {
      return {
        cars,
        empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        next: [pageRequest(pageNum + 1)],
        state: {
          recordsProcessed,
          recordsSkipped,
          pendingEof: { kind: "after-short", page: pageNum, emptySeen: 0 },
        },
      };
    }

    if (pageNum >= MAX_CATALOG_PAGES) {
      throw new Error(`GO Pull-It exceeded maximum catalog size of ${MAX_CATALOG_PAGES} pages.`);
    }

    return {
      cars,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      next: [pageRequest(pageNum + 1)],
      state: { recordsProcessed, recordsSkipped, pendingEof: null },
    };
  },
  toVehicle(row, yard) {
    const year = Number.parseInt(row.year, 10);
    const canonicalVin = inventoryVin(row.vin, String(year));
    const stockNumber = row.title.length > 0 ? row.title : null;
    const make = normalizeCanonicalMake(row.make);

    if (
      !Number.isInteger(year) ||
      year <= 0 ||
      make.length === 0 ||
      row.model.length === 0 ||
      (canonicalVin === null && stockNumber === null)
    ) {
      return VehicleResult.rejected(
        canonicalVin === null && stockNumber === null
          ? "Non-canonical VIN without yard stock number."
          : "Invalid required YMM.",
        undefined,
        {
          stockNumber,
          partialVin: row.vin,
          year: Number.isInteger(year) ? year : null,
          make: make || null,
          model: row.model || null,
        },
      );
    }

    const detailsUrl =
      stockNumber !== null
        ? new URL(`/inventory/${stockNumber.toLowerCase()}/`, ORIGIN).toString()
        : null;

    return VehicleResult.accepted({
      source: "gopullit",
      vin: canonicalVin ?? row.vin,
      year,
      make,
      model: row.model,
      color: null,
      stockNumber,
      imageUrl: row.imageUrl,
      availableDate: parseYardDate(row.yardDate),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 0,
      lng: yard.lng ?? 0,
      section: null,
      row: row.row,
      space: null,
      detailsUrl,
      partsUrl: `${ORIGIN}/parts-price-list/`,
      pricesUrl: `${ORIGIN}/parts-price-list/`,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
