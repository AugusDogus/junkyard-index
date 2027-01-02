import {
  documentedOverride,
  inventoryVin,
  normalizeCanonicalMake,
  Schema,
  VehicleResult,
  YardService,
  pageContacts,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  assertAllowedKeys,
  assertCompleteHtmlDocument,
  cleanOptionalText,
  decodeJsonBody,
  decodeJsonOrNull,
  extractCanonicalHrefs,
  htmlVisibleText,
  ownerGuardFailure,
} from "../platforms/json-rest.ts";

const ORIGIN = "https://www.sandwauto.com";
const OWNER_URL = `${ORIGIN}/locations/u-pull`;
const CATALOG_URL = `${ORIGIN}/inventory-search`;
const API_URL = `${ORIGIN}/api/inventory/vehicles`;
const CODE = "lithonia-upull";

const TOP_LEVEL_KEYS = new Set(["status", "lastSyncedAt", "vehicles"]);

const RECORD_KEYS = new Set([
  "year",
  "make",
  "model",
  "vin",
  "vinLast6",
  "stockNumber",
  "color",
  "location",
  "arrivalDate",
  "imageUrl",
]);

const ISO_MIDNIGHT_RE = /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/u;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const ROW_RE = /^Row (\d+)$/u;
const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp)$/iu;

const optStr = Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String)));
const optJson = Schema.optionalKey(Schema.UndefinedOr(Schema.Json));

const SandwRecordSchema = Schema.Struct({
  year: Schema.optionalKey(
    Schema.UndefinedOr(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  ),
  make: optStr,
  model: optStr,
  vin: optStr,
  vinLast6: optStr,
  stockNumber: optJson,
  color: optJson,
  location: optJson,
  arrivalDate: optJson,
  imageUrl: optJson,
});

const SandwInventorySchema = Schema.Struct({
  status: Schema.Literals(["current", "stale"]),
  lastSyncedAt: Schema.String,
  vehicles: Schema.Array(SandwRecordSchema),
});

interface SandwResolvedRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color: string | null;
  readonly stockNumber: string | null;
  readonly imageUrl: string | null;
  readonly availableDate: string | null;
  readonly row: string | null;
}

const SANDW_YARD: YardDefinition = {
  code: CODE,
  name: "S&W U-Pull, U-Save",
  operator: "S&W Automotive Parts",
  address: "1826 Lithonia Industrial Blvd",
  city: "Lithonia",
  state: "GA",
  stateName: "Georgia",
  postalCode: "30058",
  lat: 33.734542912905,
  lng: -84.115684003701,
  websiteUrl: OWNER_URL,
  phone: "770-482-9500",
  email: null,
  service: YardService.resolve("sandw", CODE),
  initialMinimumCount: 208,
};

function pageReq(
  key: string,
  kind: PageRequest["kind"],
  url: string,
  expectedMime: PageRequest["expectedMime"],
): PageRequest {
  return {
    key,
    kind,
    url,
    expectedMime,
    followRedirects: false,
    yardCode: CODE,
  };
}

function checkIdentityHtml(
  html: string,
  expectedCanonical: string,
  requiredPhrases: readonly string[],
): string | null {
  const cleaned = assertCompleteHtmlDocument(html, `S&W ${expectedCanonical}`);
  const canonicals = extractCanonicalHrefs(cleaned);

  if (canonicals.length !== 1 || canonicals[0] !== expectedCanonical) {
    return `S&W canonical link changed (expected ${expectedCanonical}).`;
  }

  const visible = htmlVisibleText(cleaned);

  for (const phrase of [SANDW_YARD.name, ...requiredPhrases]) {
    if (!visible.includes(phrase)) {
      return `S&W page ${expectedCanonical} missing expected phrase "${phrase}".`;
    }
  }

  return null;
}

function parseArrivalDate(raw: Schema.Json | undefined): string | null {
  const str = decodeJsonOrNull(Schema.String, raw);

  if (str === null || !ISO_MIDNIGHT_RE.test(str)) return null;
  const parsed = new Date(str);

  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === str
    ? str.slice(0, 10)
    : null;
}

function parseImageUrl(raw: Schema.Json | undefined, stock: string | null): string | null {
  const str = decodeJsonOrNull(Schema.String, raw);

  if (str === null || stock === null) return null;
  const url = URL.parse(str);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    !url.pathname.split("/").includes(stock) ||
    !IMAGE_EXT_RE.test(url.pathname)
  ) {
    return null;
  }

  return url.href;
}

function parseSandwOptionalText(raw: Schema.Json | undefined): string | null {
  const str = decodeJsonOrNull(Schema.String, raw);

  return str !== null ? cleanOptionalText(str, 200) : null;
}

const OPTIONAL_KEYS = ["color", "stockNumber", "imageUrl", "availableDate", "row"] as const;

export const SANDW_SOURCE: SourceDefinition<SandwResolvedRow> = {
  source: "sandw",
  yards: { kind: "static", yards: [SANDW_YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "sandw",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      requestTimeoutMs: documentedOverride(20_000, "S&W legacy 20s request and body deadline."),
      maxBodyBytes: documentedOverride(
        2 * 1024 * 1024,
        "S&W legacy 2 MiB HTML and JSON response cap.",
      ),
      spacingMs: documentedOverride(1_600, "S&W legacy 1.6s pacing gap."),
    },
  },
  start: () => ({
    pages: [pageReq("sw:owner", "owner-guard", OWNER_URL, "text/html")],
    initialState: undefined,
  }),
  read(page, body) {
    if (page.kind === "owner-guard") {
      const err = checkIdentityHtml(body.body, OWNER_URL, [
        "Bring Your Own Tools",
        "$2 Admission",
        "S&W Full Service",
      ]);

      return err !== null
        ? ownerGuardFailure(CODE, err)
        : {
            contacts: pageContacts(CODE, body.body, ["address", "postalCode", "phone"]),
            next: [pageReq("sw:scope", "config-guard", CATALOG_URL, "text/html")],
          };
    }

    if (page.kind === "config-guard") {
      const err = checkIdentityHtml(body.body, CATALOG_URL, [
        "Search U-Pull Vehicles",
        "Listings come from the daily CRUSH yard report.",
        "U-Pull Vehicle Inventory",
      ]);

      return err !== null
        ? ownerGuardFailure(CODE, err)
        : { next: [pageReq("sw:catalog", "listing", API_URL, "application/json")] };
    }

    const rawDecoded = decodeJsonBody(body, Schema.Json, "S&W /api/inventory/vehicles");
    const rawTop = assertAllowedKeys(rawDecoded, TOP_LEVEL_KEYS, "S&W /api/inventory/vehicles");

    if (!Array.isArray(rawTop.vehicles)) {
      throw new Error("S&W /api/inventory/vehicles: expected vehicles array.");
    }

    for (const [index, rawRecord] of rawTop.vehicles.entries()) {
      assertAllowedKeys(rawRecord, RECORD_KEYS, `S&W vehicle[${index}]`);
    }

    const report = decodeJsonBody(body, SandwInventorySchema, "S&W /api/inventory/vehicles");

    if (
      !ISO_DATETIME_RE.test(report.lastSyncedAt) ||
      !Number.isFinite(Date.parse(report.lastSyncedAt))
    ) {
      throw new Error(`S&W invalid lastSyncedAt "${report.lastSyncedAt}".`);
    }

    if (report.vehicles.length < 1 || report.vehicles.length > 10_000) {
      throw new Error(`S&W vehicle array length ${report.vehicles.length} outside [1, 10000].`);
    }

    const identities = new Map<string, string>();
    const stocks = new Map<string, Set<string>>();
    const resolvedByVin = new Map<string, SandwResolvedRow>();

    const metadata = new Map<string, Record<(typeof OPTIONAL_KEYS)[number], Set<string>>>();

    const rejected: RejectedRowObservation[] = [];

    for (const record of report.vehicles) {
      const rawYear = String(record.year ?? "");
      const year = /^\d{4}$/u.test(rawYear) ? Number(rawYear) : 0;
      const vin = inventoryVin(record.vin ?? "", rawYear);
      const stock = parseSandwOptionalText(record.stockNumber);

      if (vin !== null) {
        const identity = JSON.stringify([
          record.year ?? null,
          record.make ?? null,
          record.model ?? null,
        ]);

        const prev = identities.get(vin);

        if (prev !== undefined && prev !== identity) {
          throw new Error(`S&W repeated VIN ${vin} has conflicting native YMM.`);
        }

        identities.set(vin, identity);

        if (stock !== null) {
          const owners = stocks.get(stock) ?? new Set<string>();
          owners.add(vin);
          stocks.set(stock, owners);

          if (owners.size > 1) {
            throw new Error(`S&W stock "${stock}" is bound to multiple VINs.`);
          }
        }
      }

      const make = parseSandwOptionalText(record.make);
      const model = parseSandwOptionalText(record.model);

      if (
        vin === null ||
        year < 1886 ||
        year > 2100 ||
        make === null ||
        model === null ||
        (record.vinLast6 !== null &&
          record.vinLast6 !== undefined &&
          record.vinLast6 !== "" &&
          record.vinLast6 !== vin.slice(-6))
      ) {
        rejected.push({
          yardCode: CODE,
          vin,
          reason: vin === null ? "Invalid or missing VIN." : "Invalid YMM or vinLast6 mismatch.",
          context: {
            stockNumber: stock,
            partialVin: record.vin ?? null,
            year: year > 0 ? year : null,
            make,
            model,
          },
        });
        continue;
      }

      const location = parseSandwOptionalText(record.location);

      const candidate: SandwResolvedRow = {
        vin,
        year,
        make: normalizeCanonicalMake(make),
        model,
        color: parseSandwOptionalText(record.color),
        stockNumber: stock,
        imageUrl: parseImageUrl(record.imageUrl, stock),
        availableDate: parseArrivalDate(record.arrivalDate),
        row: location !== null ? (ROW_RE.exec(location)?.[1] ?? null) : null,
      };

      const values = metadata.get(vin) ?? {
        color: new Set<string>(),
        stockNumber: new Set<string>(),
        imageUrl: new Set<string>(),
        availableDate: new Set<string>(),
        row: new Set<string>(),
      };

      for (const key of OPTIONAL_KEYS) {
        const val = candidate[key];

        if (val !== null) values[key].add(val);
      }

      metadata.set(vin, values);

      if (!resolvedByVin.has(vin)) resolvedByVin.set(vin, candidate);
    }

    const cars: RawRowObservation<SandwResolvedRow>[] = [];

    for (const [vin, base] of resolvedByVin) {
      const values = metadata.get(vin);

      const reconciled: SandwResolvedRow = {
        ...base,
        color: values && values.color.size === 1 ? ([...values.color][0] ?? null) : null,
        stockNumber:
          values && values.stockNumber.size === 1 ? ([...values.stockNumber][0] ?? null) : null,
        imageUrl: values && values.imageUrl.size === 1 ? ([...values.imageUrl][0] ?? null) : null,
        availableDate:
          values && values.availableDate.size === 1 ? ([...values.availableDate][0] ?? null) : null,
        row: values && values.row.size === 1 ? ([...values.row][0] ?? null) : null,
      };

      cars.push({ yardCode: CODE, identityKey: vin, row: reconciled });
    }

    const warnings =
      report.status === "stale"
        ? [
            `S&W serves cached inventory marked stale; native lastSyncedAt=${report.lastSyncedAt}. Confirm availability with the yard.`,
          ]
        : undefined;

    return { cars, rejected, warnings };
  },
  toVehicle(row, yard) {
    return VehicleResult.accepted({
      source: "sandw",
      vin: row.vin,
      year: row.year,
      make: row.make,
      model: row.model,
      color: row.color,
      stockNumber: row.stockNumber,
      imageUrl: row.imageUrl,
      availableDate: row.availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 33.734542912905,
      lng: yard.lng ?? -84.115684003701,
      section: null,
      row: row.row,
      space: null,
      detailsUrl: CATALOG_URL,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
