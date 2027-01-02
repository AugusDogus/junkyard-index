import {
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  Region,
  Schema,
  VehicleResult,
  YardService,
  type PageRequest,
  type RawRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  decodeJsonBody,
  hasValidCoordinates,
  normalizePublicHttpUrl,
} from "../platforms/json-rest.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const API_ORIGIN = "https://api.wrenchapart.com";
const WEB_ORIGIN = "https://wrenchapart.com";
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const optText = Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String)));
const optNum = Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Number)));
const namedObj = Schema.Struct({ name: Schema.String });

const LocationSchema = Schema.Struct({
  id: positiveInt,
  name: optText,
  slug: optText,
  street: optText,
  city: optText,
  state: optText,
  zip: optText,
  phone: optText,
  geoLat: optNum,
  geoLng: optNum,
});

const VehicleSchema = Schema.Struct({
  yard: positiveInt,
  vin: optText,
  modelYear: optNum,
  make: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(namedObj))),
  model: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(namedObj))),
  photo: optText,
  color: optText,
  stockNumber: optText,
  dateAdded: optText,
  row: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Struct({ id: optNum })))),
});

interface WrenchApartRow {
  readonly vin: string | null;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly photo: string | null;
  readonly color: string | null;
  readonly stockNumber: string | null;
  readonly dateAdded: string | null;
  readonly rowId: number | null;
  readonly pricesUrl: string | null;
}

type WrenchApartState = {
  readonly pricesUrlByCode: Readonly<Record<string, string | null>>;
};

function resolveRegion(raw: string) {
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;

  return (
    Region.fromAbbr(trimmed) ??
    Region.fromSlug(
      trimmed
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-|-$/gu, ""),
    )
  );
}

function buildPricesUrl(slug: string | null | undefined): string | null {
  const trimmed = slug?.trim();

  return trimmed && SLUG_RE.test(trimmed) ? `${WEB_ORIGIN}/${trimmed}-price-list.html` : null;
}

function buildYard(loc: typeof LocationSchema.Type): YardDefinition | null {
  const name = loc.name?.trim();
  const city = loc.city?.trim();
  const rawState = loc.state?.trim();

  if (!name || !city || !rawState) return null;

  const region = resolveRegion(rawState);

  if (region === null || !hasValidCoordinates(loc.geoLat, loc.geoLng)) return null;

  const code = String(loc.id);

  return {
    code,
    name: `Wrench-A-Part - ${name}`,
    operator: "Wrench-A-Part",
    address: loc.street?.trim() || null,
    city,
    state: region.abbr,
    stateName: region.name,
    postalCode: loc.zip?.trim() || null,
    lat: loc.geoLat ?? null,
    lng: loc.geoLng ?? null,
    websiteUrl: null,
    phone: loc.phone?.trim() || null,
    email: null,
    service: YardService.resolve("wrenchapart", code),
    initialMinimumCount: 1,
  };
}

function yardPageRequest(locationId: number): PageRequest {
  const code = String(locationId);

  return {
    key: `wa:yard:${code}`,
    kind: "listing",
    url: `${API_ORIGIN}/v1/vehicles?locationId=${code}`,
    expectedMime: "application/json",
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    yardCode: code,
  };
}

export const WRENCHAPART_SOURCE: SourceDefinition<WrenchApartRow, WrenchApartState> = {
  source: "wrenchapart",
  identityMode: "vin-or-yard-id",
  yards: { kind: "discovered" },
  site: {
    baseUrl: API_ORIGIN,
    platform: "wrenchapart",
    transport: "http",
    limits: {
      maxBodyBytes: documentedOverride(
        8_000_000,
        "Wrench-A-Part returns an unpaginated JSON array per yard up to 8 MiB.",
      ),
      spacingMs: documentedOverride(1_100, "Wrench-A-Part legacy 1.1s request spacing."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "wa:locations",
        kind: "directory",
        url: `${API_ORIGIN}/locations`,
        expectedMime: "application/json",
        deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
      },
    ],
    initialState: { pricesUrlByCode: {} },
  }),
  read(page, body, ctx) {
    if (page.kind === "directory") {
      const locations = decodeJsonBody(
        body,
        Schema.Array(LocationSchema),
        "Wrench-A-Part /locations",
      );

      const seenIds = new Set<number>();

      for (const loc of locations) {
        if (seenIds.has(loc.id)) {
          throw new Error(`Wrench-A-Part /locations returned duplicate location id ${loc.id}.`);
        }

        seenIds.add(loc.id);
      }

      if (locations.length === 0) {
        throw new Error("Wrench-A-Part /locations returned an empty yard directory.");
      }

      const sorted = [...locations].sort((a, b) => a.id - b.id);
      const discoveredYards: YardDefinition[] = [];
      const pricesUrlByCode: Record<string, string | null> = {};
      const next: PageRequest[] = [];

      for (const loc of sorted) {
        const yard = buildYard(loc);

        if (yard === null) continue;
        discoveredYards.push(yard);
        pricesUrlByCode[yard.code] = buildPricesUrl(loc.slug);
        next.push(yardPageRequest(loc.id));
      }

      if (discoveredYards.length === 0) {
        throw new Error("Wrench-A-Part /locations contained no yards with usable coordinates.");
      }

      return { discoveredYards, next, state: { pricesUrlByCode } };
    }

    const yardCode = page.yardCode;

    if (yardCode === undefined) {
      throw new Error(`Wrench-A-Part listing page "${page.key}" is missing yardCode.`);
    }

    const expectedLocationId = Number(yardCode);

    const records = decodeJsonBody(
      body,
      Schema.Array(VehicleSchema),
      `Wrench-A-Part /v1/vehicles?locationId=${yardCode}`,
    );

    if (records.some((record) => record.yard !== expectedLocationId)) {
      throw new Error(
        `Wrench-A-Part locationId=${yardCode} returned vehicles from another yard; filter contract changed.`,
      );
    }

    const pricesUrl = ctx.state.pricesUrlByCode[yardCode] ?? null;

    const cars: RawRowObservation<WrenchApartRow>[] = records.map((record, index) => {
      const rawVin = record.vin?.trim().toUpperCase() ?? null;

      const year =
        record.modelYear !== null &&
        record.modelYear !== undefined &&
        Number.isInteger(record.modelYear)
          ? record.modelYear
          : null;

      const canonical =
        rawVin !== null && year !== null ? inventoryVin(rawVin, String(year)) : null;

      return {
        yardCode,
        identityKey: canonical ?? record.stockNumber?.trim() ?? `row-${index}`,
        row: {
          vin: rawVin,
          year,
          make: record.make?.name.trim() ?? null,
          model: record.model?.name.trim() ?? null,
          photo: record.photo ?? null,
          color: record.color ?? null,
          stockNumber: record.stockNumber?.trim() || null,
          dateAdded: record.dateAdded ?? null,
          rowId:
            record.row?.id !== null &&
            record.row?.id !== undefined &&
            Number.isFinite(record.row.id)
              ? record.row.id
              : null,
          pricesUrl,
        },
      };
    });

    return { cars };
  },
  toVehicle(row, yard) {
    const rawVin = row.vin && row.vin.length > 0 ? row.vin : null;
    const year = row.year;
    const make = row.make ? normalizeCanonicalMake(row.make) : "";
    const model = row.model ?? "";

    const canonicalVin =
      rawVin !== null && year !== null ? inventoryVin(rawVin, String(year)) : null;

    const stockNumber = row.stockNumber;

    const ctx = {
      stockNumber,
      partialVin: rawVin,
      year,
      make: make || null,
      model: model || null,
    };

    if (
      (canonicalVin === null && stockNumber === null) ||
      year === null ||
      year <= 0 ||
      make.length === 0 ||
      model.length === 0
    ) {
      return VehicleResult.rejected(
        canonicalVin === null && stockNumber === null
          ? "Invalid or missing VIN and stock number."
          : "Invalid YMM.",
        canonicalVin ?? undefined,
        ctx,
      );
    }

    if (yard.lat === null || yard.lng === null) {
      return VehicleResult.rejected("Missing yard coordinates.", canonicalVin ?? undefined, ctx);
    }

    const parsedDate = row.dateAdded ? new Date(row.dateAdded) : null;

    const availableDate =
      parsedDate !== null && Number.isFinite(parsedDate.getTime())
        ? parsedDate.toISOString()
        : null;

    const displayVin = canonicalVin ?? rawVin ?? stockNumber ?? "";

    return VehicleResult.accepted({
      source: "wrenchapart",
      vin: displayVin,
      year,
      make,
      model,
      color: normalizeCanonicalColor(row.color),
      stockNumber,
      imageUrl: normalizePublicHttpUrl(row.photo),
      availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat,
      lng: yard.lng,
      section: null,
      row: row.rowId === null ? null : String(row.rowId),
      space: null,
      detailsUrl:
        rawVin !== null ? `${WEB_ORIGIN}/vehicle-info/${encodeURIComponent(rawVin)}` : null,
      partsUrl: null,
      pricesUrl: row.pricesUrl,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
