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
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  assertAllowedKeys,
  assertCompleteHtmlDocument,
  assertStableTotal,
  cleanOptionalText,
  decodeJsonBody,
  extractAnchorHrefs,
  extractCanonicalHrefs,
  extractHtmlElements,
  formatCalendarDate,
  htmlAttribute,
  htmlVisibleText,
  ownerGuardFailure,
  validateOffsetPage,
} from "../platforms/json-rest.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://www.lonestarimport.com";
const CODE = "houston";
const DOC_PATHS = ["/", "/about", "/contact", "/new-arrivals"] as const;
const CONTACT_DOC_INDEX = DOC_PATHS.indexOf("/contact");
const PAGE_SIZE = 20;
const MAX_PAGES = 500;
const STOCK_RE = /^LS\d{1,7}$/u;
const GUID_RE = /^[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}$/iu;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})T00:00:00$/u;

const BLOCKED_RE =
  /access denied|just a moment|verify you are human|captcha|checking your browser/iu;

const TOP_KEYS = new Set(["data", "pagination"]);
const PAGINATION_KEYS = new Set(["page", "limit", "total", "hasMore", "totalPages"]);

const RECORD_KEYS = new Set([
  "Stock",
  "License",
  "Make",
  "Manufacturer",
  "Model",
  "ModelLong",
  "PriImpact",
  "VIN",
  "Yr",
  "DateEntered",
  "Description",
  "GUID",
  "PrimaryImageId",
]);

const MAKE_ALIASES = new Map(
  Object.entries({
    "BAVARIAN MOTOR WORKS (BMW)": "BMW",
    "MASERATI MOTORS": "Maserati",
    "M G": "MG",
  }),
);

const CATEGORY_MANUFACTURERS = new Set([
  "EXOTIC VEHICLES",
  "MISC DOMESTIC LRG TRUCKS",
  "GM TRUCKS",
  "CHEVROLET GEO",
]);

const CATEGORY_PREFIX_RE = /^(BENTLEY|LAMBORGHINI|FREIGHTLINER|CHEVROLET|CHEVY|GMC|GEO)(?:\s|$)/u;

const nullStr = Schema.NullOr(Schema.String);

const RecordSchema = Schema.Struct({
  Stock: nullStr,
  License: nullStr,
  Make: nullStr,
  Manufacturer: nullStr,
  Model: nullStr,
  ModelLong: nullStr,
  PriImpact: nullStr,
  VIN: nullStr,
  Yr: Schema.NullOr(Schema.Int),
  DateEntered: nullStr,
  Description: nullStr,
  GUID: nullStr,
  PrimaryImageId: nullStr,
});

const PageSchema = Schema.Struct({
  data: Schema.Array(RecordSchema),
  pagination: Schema.Struct({
    page: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    limit: Schema.Literal(PAGE_SIZE),
    total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    hasMore: Schema.Boolean,
    totalPages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
});

const NextDataSchema = Schema.Struct({
  page: Schema.String,
  buildId: Schema.NonEmptyString,
});

type LonestarState = {
  readonly expectedTotal: number | null;
  readonly excludedCount: number;
  readonly seenVinSigs: readonly string[];
  readonly duplicateCount: number;
};

const LONESTAR_YARD: YardDefinition = {
  code: CODE,
  name: "Lonestar Imports",
  operator: "Lonestar Imports",
  address: "6621 Liberty Rd",
  city: "Houston",
  state: "TX",
  stateName: "Texas",
  postalCode: "77028",
  lat: 29.7951041,
  lng: -95.2997656,
  websiteUrl: `${ORIGIN}/`,
  phone: "713-785-5151",
  email: null,
  mapUrl: "29.7951041,-95.2997656",
  service: YardService.resolve("lonestarimports", CODE),
  initialMinimumCount: 843,
};

const LONESTAR_DEFER_SCHEDULE_MS = [300_000, 900_000, 2_100_000, 3_600_000] as const;

function docRequest(index: number): PageRequest {
  const path = DOC_PATHS[index] ?? "/";

  return {
    key: `ls:doc:${index}`,
    kind: index === 3 ? "config-guard" : "owner-guard",
    url: `${ORIGIN}${path}`,
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    deferBackoffMs: [...LONESTAR_DEFER_SCHEDULE_MS],
    yardCode: CODE,
  };
}

function apiRequest(pageNum: number): PageRequest {
  return {
    key: `ls:p:${pageNum}`,
    kind: "listing",
    url: `${ORIGIN}/api/new-arrivals?page=${pageNum}`,
    expectedMime: "application/json",
    followRedirects: false,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    deferBackoffMs: [...LONESTAR_DEFER_SCHEDULE_MS],
    yardCode: CODE,
  };
}

function verifyDocument(rawHtml: string, index: number): string | null {
  const path = DOC_PATHS[index];

  if (path === undefined) return `Invalid Lonestar document index ${index}.`;

  const cleaned = assertCompleteHtmlDocument(rawHtml, `Lonestar ${path}`);

  for (const tagRe of [/<html\b/giu, /<body\b/giu, /<\/body\s*>/giu, /<\/html\s*>/giu]) {
    if ([...cleaned.matchAll(tagRe)].length !== 1) {
      return `Lonestar ${path} has duplicate or missing document wrapper tags.`;
    }
  }

  const visible = htmlVisibleText(cleaned);

  if (BLOCKED_RE.test(visible)) {
    return `Lonestar ${path} returned access-control content.`;
  }

  const canonicals = extractCanonicalHrefs(cleaned);

  if (canonicals.length !== 1 || canonicals[0] !== `${ORIGIN}${path}`) {
    return `Lonestar ${path} canonical link changed.`;
  }

  const hrefs = extractAnchorHrefs(cleaned);
  const footers = extractHtmlElements(cleaned, "footer");
  const footerText = footers[0] !== undefined ? htmlVisibleText(footers[0].innerHtml) : "";

  if (
    footers.length !== 1 ||
    !footerText.includes("LONESTAR") ||
    !hrefs.includes("/new-arrivals") ||
    !hrefs.includes("/search")
  ) {
    return `Lonestar ${path} owner or inventory links changed.`;
  }

  if (index === 0 && !["since 1989", "22 acres"].every((v) => visible.includes(v))) {
    return "Lonestar homepage facility assertions changed.";
  }

  if (
    index === 1 &&
    !["3,000+", "Vehicles in Inventory", "dismantle"].every((v) => visible.includes(v))
  ) {
    return "Lonestar about page inventory assertions changed.";
  }

  const nextScripts = extractHtmlElements(
    rawHtml,
    "script",
    (tag) => htmlAttribute(tag, "id") === "__NEXT_DATA__",
  );

  if (nextScripts.length !== 1 || nextScripts[0] === undefined) {
    return `Lonestar ${path} missing __NEXT_DATA__ payload.`;
  }

  let nextData: typeof NextDataSchema.Type;

  try {
    nextData = Schema.decodeUnknownSync(NextDataSchema)(JSON.parse(nextScripts[0].innerHtml));
  } catch {
    return `Lonestar ${path} __NEXT_DATA__ payload is invalid.`;
  }

  if (nextData.page !== path) {
    return `Lonestar ${path} __NEXT_DATA__ page mismatch ("${nextData.page}").`;
  }

  const nextAssetSrcs: string[] = [];

  for (const [tag] of rawHtml.matchAll(/<script\b[^>]*>/giu)) {
    const src = htmlAttribute(tag, "src");

    if (src !== null && src.startsWith("/_next/")) nextAssetSrcs.push(src);
  }

  if (
    nextAssetSrcs.length === 0 ||
    (index === 3 && !nextAssetSrcs.some((src) => src.includes("/pages/new-arrivals-")))
  ) {
    return `Lonestar ${path} Next.js inventory bundle changed.`;
  }

  return null;
}

function isInactiveRow(row: typeof RecordSchema.Type): boolean {
  const description = row.Description?.trim().toUpperCase() ?? "";

  return (
    /\bCRUSH(?:ED)?\b/u.test(description) ||
    /^SOLD\b/u.test(description) ||
    /(?:^|[,\s])-SOLD-+(?:$|\s)/u.test(description) ||
    /\bVIN#\s+[A-Z0-9]{5,17}\s+SOLD\s*\d{1,2}\/\d{1,2}\/\d{2,4}$/u.test(description)
  );
}

function resolveMake(row: typeof RecordSchema.Type): string | null {
  const native = cleanOptionalText(row.Manufacturer)?.toUpperCase();

  if (native === undefined) return null;

  const alias = MAKE_ALIASES.get(native);

  if (alias !== undefined) return alias;

  if (CATEGORY_MANUFACTURERS.has(native)) {
    for (const label of [row.Make, row.ModelLong]) {
      const literal = label?.trim().toUpperCase() ?? "";

      if (/^CHEVY GEO\s/u.test(literal)) return "Geo";

      const prefix = CATEGORY_PREFIX_RE.exec(literal)?.[1];

      if (prefix !== undefined) {
        return prefix === "CHEVY" ? "Chevrolet" : normalizeCanonicalMake(prefix);
      }
    }

    return null;
  }

  if (/UNKNOWN|MISC|EXOTIC|OTHER|^0+$/u.test(native)) return null;

  return normalizeCanonicalMake(native.replace(/ TRUCKS?$/u, ""));
}

function parseDateEntered(raw: string | null): string | null {
  const match = DATE_RE.exec(raw ?? "");

  return match !== null
    ? formatCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
    : null;
}

function acceptedIdentitySig(row: typeof RecordSchema.Type): string | null {
  if (
    row.VIN === null ||
    row.Yr === null ||
    row.Yr < 1886 ||
    row.Yr > 2100 ||
    row.Stock === null ||
    !STOCK_RE.test(row.Stock) ||
    row.GUID === null ||
    !GUID_RE.test(row.GUID) ||
    row.Model === null ||
    row.Manufacturer === null ||
    cleanOptionalText(row.Make) === null ||
    cleanOptionalText(row.Model) === null ||
    cleanOptionalText(row.Manufacturer) === null
  ) {
    return null;
  }

  const vin = inventoryVin(row.VIN, String(row.Yr));

  if (vin === null || /^(.)\1+$/u.test(vin)) return null;

  const manufacturer = resolveMake(row);
  const model = cleanOptionalText(row.ModelLong) ?? cleanOptionalText(row.Model);

  if (manufacturer === null || model === null) return null;

  return `${vin}|${row.Yr}|${normalizeCanonicalMake(manufacturer).toUpperCase()}|${model.trim().toUpperCase()}|${row.Stock}`;
}

export const LONESTARIMPORTS_SOURCE: SourceDefinition<typeof RecordSchema.Type, LonestarState> = {
  source: "lonestarimports",
  realVinConflictPolicy: "quarantine-on-identity-mismatch",
  yards: { kind: "static", yards: [LONESTAR_YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "lonestarimports",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      requestTimeoutMs: documentedOverride(20_000, "Lonestar Imports legacy 20s attempt deadline."),
      maxBodyBytes: documentedOverride(
        2 * 1024 * 1024,
        "Lonestar Imports legacy 2 MiB response cap.",
      ),
      spacingMs: documentedOverride(2_500, "Lonestar Imports legacy 2.5s pacing gap."),
      maxPagesPerChunk: documentedOverride(
        25,
        "Keep Lonestar Imports chunks well inside wall budget at 2.5s pacing.",
      ),
    },
  },
  start: () => ({
    pages: [docRequest(0)],
    initialState: { expectedTotal: null, excludedCount: 0, seenVinSigs: [], duplicateCount: 0 },
  }),
  read(page, body, ctx) {
    if (page.key.startsWith("ls:doc:")) {
      const idx = Number(page.key.slice("ls:doc:".length));
      const err = verifyDocument(body.body, idx);

      if (err !== null) return ownerGuardFailure(CODE, err);

      return {
        contacts:
          idx === CONTACT_DOC_INDEX
            ? pageContacts(CODE, body.body, ["address", "postalCode", "phone", "mapUrl"])
            : undefined,
        next: [idx + 1 < DOC_PATHS.length ? docRequest(idx + 1) : apiRequest(1)],
        state: ctx.state,
      };
    }

    const expectedPage = Number(page.key.slice("ls:p:".length));
    const rawUnknown = decodeJsonBody(body, Schema.Json, `Lonestar page ${expectedPage}`);
    const topObj = assertAllowedKeys(rawUnknown, TOP_KEYS, `Lonestar page ${expectedPage}`);
    assertAllowedKeys(
      topObj.pagination ?? null,
      PAGINATION_KEYS,
      `Lonestar page ${expectedPage} pagination`,
    );

    if (!Array.isArray(topObj.data)) {
      throw new Error(`Lonestar page ${expectedPage}: expected data array.`);
    }

    for (const [index, rawRow] of topObj.data.entries()) {
      assertAllowedKeys(rawRow, RECORD_KEYS, `Lonestar page ${expectedPage} row[${index}]`);
    }

    const decoded = decodeJsonBody(body, PageSchema, `Lonestar page ${expectedPage}`);
    const pag = decoded.pagination;

    if (pag.page !== expectedPage) {
      throw new Error(`Lonestar expected page ${expectedPage}, received page ${pag.page}.`);
    }

    const total = assertStableTotal(
      ctx.state.expectedTotal,
      pag.total,
      `Lonestar page ${expectedPage}`,
    );

    const { totalPages } = validateOffsetPage({
      page: pag.page,
      pageSize: PAGE_SIZE,
      total,
      itemCount: decoded.data.length,
      hasNext: pag.hasMore,
      maxPages: MAX_PAGES,
      context: "Lonestar Imports",
    });

    if (pag.totalPages !== totalPages) {
      throw new Error(
        `Lonestar page ${expectedPage} reported totalPages=${pag.totalPages}, expected ${totalPages}.`,
      );
    }

    const cars: RawRowObservation<typeof RecordSchema.Type>[] = [];
    const seenVinSigs = new Set(ctx.state.seenVinSigs);
    let excludedOnPage = 0;
    let duplicatesOnPage = 0;

    for (const [index, row] of decoded.data.entries()) {
      if (row.Stock !== null && !STOCK_RE.test(row.Stock)) {
        throw new Error(`Lonestar stock "${row.Stock}" outside LS own-stock namespace.`);
      }

      if (
        row.PrimaryImageId !== null &&
        row.GUID !== null &&
        !row.PrimaryImageId.toUpperCase().startsWith(`${row.GUID.toUpperCase()}||`)
      ) {
        throw new Error(
          `Lonestar PrimaryImageId "${row.PrimaryImageId}" does not match donor GUID "${row.GUID}".`,
        );
      }

      if (isInactiveRow(row)) {
        excludedOnPage += 1;
        continue;
      }

      const identitySig = acceptedIdentitySig(row);

      if (identitySig !== null) {
        if (seenVinSigs.has(identitySig)) {
          duplicatesOnPage += 1;
        } else {
          seenVinSigs.add(identitySig);
        }
      }

      const canonicalVin =
        row.VIN !== null && row.Yr !== null ? inventoryVin(row.VIN, String(row.Yr)) : null;

      cars.push({
        yardCode: CODE,
        identityKey: canonicalVin ?? row.Stock ?? `p${expectedPage}-r${index}`,
        row,
      });
    }

    const excludedCount = ctx.state.excludedCount + excludedOnPage;
    const duplicateCount = ctx.state.duplicateCount + duplicatesOnPage;
    const isFinal = !pag.hasMore;

    return {
      cars,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      next: isFinal ? [] : [apiRequest(expectedPage + 1)],
      claimedTotal: isFinal
        ? { scope: "yard", count: Math.max(0, total - excludedCount - duplicateCount) }
        : undefined,
      state: {
        expectedTotal: total,
        excludedCount,
        seenVinSigs: isFinal ? [] : [...seenVinSigs],
        duplicateCount,
      },
    };
  },
  toVehicle(row, yard) {
    const vin = row.VIN !== null && row.Yr !== null ? inventoryVin(row.VIN, String(row.Yr)) : null;

    const manufacturer = resolveMake(row);
    const model = cleanOptionalText(row.ModelLong) ?? cleanOptionalText(row.Model);

    const ctx = {
      stockNumber: row.Stock,
      partialVin: row.VIN,
      year: row.Yr,
      make: manufacturer,
      model,
    };

    if (
      vin === null ||
      row.Yr === null ||
      row.Yr < 1886 ||
      row.Yr > 2100 ||
      manufacturer === null ||
      model === null ||
      cleanOptionalText(row.Make) === null ||
      row.Stock === null ||
      !STOCK_RE.test(row.Stock) ||
      row.GUID === null ||
      !GUID_RE.test(row.GUID) ||
      row.Model === null ||
      row.Manufacturer === null ||
      cleanOptionalText(row.Model) === null ||
      cleanOptionalText(row.Manufacturer) === null
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN." : "Invalid required Lonestar fields.",
        vin ?? undefined,
        ctx,
      );
    }

    const imageId = row.PrimaryImageId;

    const imageUrl =
      imageId !== null &&
      imageId.toUpperCase().startsWith(`${row.GUID.toUpperCase()}||`) &&
      /^[1-9]\d{0,5}$/u.test(imageId.slice(row.GUID.length + 2))
        ? `${ORIGIN}/api/image-cache/${encodeURIComponent(imageId)}`
        : null;

    const partsParams = new URLSearchParams({
      make: row.Manufacturer,
      model: row.Model,
      yr: String(row.Yr),
      stock: row.Stock,
    });

    return VehicleResult.accepted({
      source: "lonestarimports",
      vin,
      year: row.Yr,
      make: manufacturer,
      model,
      color: null,
      stockNumber: row.Stock,
      imageUrl,
      availableDate: parseDateEntered(row.DateEntered),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 29.7951041,
      lng: yard.lng ?? -95.2997656,
      section: null,
      row: null,
      space: null,
      detailsUrl: `${ORIGIN}/new-arrivals?${new URLSearchParams({ stock: row.Stock })}`,
      partsUrl: `${ORIGIN}/parts?${partsParams}`,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
