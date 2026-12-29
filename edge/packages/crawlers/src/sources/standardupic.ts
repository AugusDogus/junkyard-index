import * as Engine from "../engine/public.ts";
import {
  isUsableFieldText,
  parseCsvObjects,
  parseUsSlashDateIsoDay,
  parseValidVehicleYear,
} from "../platforms/csv-inventory.ts";
import { plainHtmlText, stripRawHtml } from "../platforms/html-scrape.ts";

const ORIGIN = "https://standardautowreckers.com";
const CATALOG_URL = `${ORIGIN}/upic-inventory/`;
const YARD_URL = `${ORIGIN}/upic-yard-toronto/`;

const PUBLISHED_CSV_URL =
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vTqoH8E231jiKALG8zOJI3J0u_5R9pRiCV2jTWqtWPjcJaQ_5LhmXrcpAz4b8rd9EWbTTeuTvh8L2ac/pub?gid=0&single=true&output=csv";

const CODE = "toronto";

const REQUIRED_HEADERS = [
  "Stock #",
  "Year",
  "Make",
  "Model",
  "Row",
  "Date Created",
  "VIN / Part Type",
] as const;

const OPTIONAL_HEADERS = ["Color", "Status", "Last Update"] as const;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Standard Auto Wreckers - Toronto",
  operator: "Standard Auto Wreckers",
  address: "1216 Sewells Rd",
  city: "Toronto",
  state: "ON",
  stateName: "Ontario",
  postalCode: "M1X 1S1",
  lat: 43.8439571,
  lng: -79.2086053,
  websiteUrl: YARD_URL,
  phone: "416-286-8686",
  email: null,
  service: Engine.YardService.resolve("standardupic", CODE),
  initialMinimumCount: 169,
};

export interface StandardupicRow {
  readonly stock: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string;
  readonly row: string;
  readonly dateCreated: string;
  readonly vin: string;
}

function isAllowedGoogleCsvHost(hostname: string): boolean {
  return hostname === "docs.google.com" || hostname.endsWith(".googleusercontent.com");
}

function csvRequest(url: string): Engine.PageRequest {
  return {
    key: "standardupic:csv",
    kind: "listing",
    url,
    expectedMime: "text/csv",
    allowedContentTypes: ["text/plain"],
    allowCrossHostRedirect: true,
    extraHeaders: {
      "cache-control": "no-cache",
      accept: "text/csv, text/plain",
    },
    yardCode: CODE,
  };
}

function parseInventoryPage(raw: string): string {
  const html = stripRawHtml(raw);

  if (
    [/<html\b/giu, /<body\b/giu, /<\/body\s*>/giu, /<\/html\s*>/giu].some(
      (re) => [...html.matchAll(re)].length !== 1,
    ) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/iu.test(html)
  ) {
    throw new Error("Standard Auto Wreckers UPIC inventory HTML is incomplete.");
  }

  const text = plainHtmlText(html);

  if (!text.includes("1216 Sewells Rd") || !text.includes("416-286-8686")) {
    throw new Error("Standard Auto Wreckers Toronto UPIC physical yard ownership changed.");
  }

  const matches = [
    ...new Set(
      [
        ...raw.matchAll(
          /https:\/\/docs\.google\.com\/spreadsheets\/d\/e\/[A-Za-z0-9_-]+\/pub\?[^"'<>\s]+output=csv/gu,
        ),
      ].map((m) => m[0].replaceAll("&amp;", "&")),
    ),
  ];

  const candidate = matches[0];

  if (matches.length !== 1 || candidate === undefined) {
    throw new Error(
      "Standard Auto Wreckers published UPIC Google Sheets CSV URL is absent or ambiguous.",
    );
  }

  const parsed = URL.parse(candidate);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.hostname !== "docs.google.com" ||
    parsed.searchParams.get("output") !== "csv"
  ) {
    throw new Error(
      "Standard Auto Wreckers published UPIC CSV URL failed host/format verification.",
    );
  }

  return parsed.href;
}

export const STANDARDUPIC_SOURCE: Engine.SourceDefinition<StandardupicRow> = {
  source: "standardupic",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "csv-inventory",
    transport: "http",
    userAgentProfile: "mozilla-minimal",
    limits: {
      spacingMs: { value: 1_500, reason: "Standard Auto Wreckers 1.5s request spacing." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "standardupic:page",
        kind: "directory",
        url: CATALOG_URL,
        expectedMime: "text/html",
        followRedirects: false,
        extraHeaders: { "cache-control": "no-cache" },
        yardCode: CODE,
      },
    ],
    initialState: undefined,
  }),
  onPageFailure(page, error) {
    if (
      page.key === "standardupic:page" &&
      (error.status === 403 ||
        error.rateLimited === true ||
        (error.status !== undefined && error.status >= 500))
    ) {
      return { next: [csvRequest(PUBLISHED_CSV_URL)] };
    }

    return null;
  },
  read(page, body) {
    if (page.key === "standardupic:page") {
      const csvUrl = parseInventoryPage(body.body);

      return { next: [csvRequest(csvUrl)] };
    }

    const finalParsed = URL.parse(body.finalUrl);

    if (
      finalParsed === null ||
      finalParsed.protocol !== "https:" ||
      !isAllowedGoogleCsvHost(finalParsed.hostname)
    ) {
      throw new Error(`Standard Auto Wreckers CSV redirected to disallowed host ${body.finalUrl}.`);
    }

    const records = parseCsvObjects(body.body.replace(/^\uFEFF/u, "").trim(), {
      requiredHeaders: REQUIRED_HEADERS,
      optionalHeaders: OPTIONAL_HEADERS,
      trimHeaders: true,
      trimCells: true,
      skipEmptyLines: true,
      requireUniqueHeaders: false,
      minRows: 1,
    });

    const rows: StandardupicRow[] = records.map((r) => ({
      stock: r["Stock #"] ?? "",
      year: r.Year ?? "",
      make: r.Make ?? "",
      model: r.Model ?? "",
      color: r.Color ?? "",
      row: r.Row ?? "",
      dateCreated: r["Date Created"] ?? "",
      vin: r["VIN / Part Type"] ?? "",
    }));

    const vinClaims = new Map<string, Set<string>>();
    const stockClaims = new Map<string, Set<string>>();

    for (const r of rows) {
      if (isUsableFieldText(r.stock)) {
        const set = stockClaims.get(r.stock) ?? new Set<string>();
        set.add(JSON.stringify([r.vin.toUpperCase(), r.year, r.make, r.model]));
        stockClaims.set(r.stock, set);
      }

      const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);

      if (vin !== null) {
        const set = vinClaims.get(vin) ?? new Set<string>();
        set.add(JSON.stringify([r.year, r.make, r.model]));
        vinClaims.set(vin, set);
      }
    }

    const ordered = [...rows].sort((a, b) => {
      const dateA = parseUsSlashDateIsoDay(a.dateCreated) ?? "";
      const dateB = parseUsSlashDateIsoDay(b.dateCreated) ?? "";

      return dateB.localeCompare(dateA) || a.stock.localeCompare(b.stock);
    });

    const cars: Engine.RawRowObservation<StandardupicRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (const [idx, r] of ordered.entries()) {
      const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
      const year = parseValidVehicleYear(r.year);

      if (
        vin === null ||
        /^([A-Z0-9])\1+$/u.test(vin) ||
        year === null ||
        !isUsableFieldText(r.make) ||
        !isUsableFieldText(r.model) ||
        (vinClaims.get(vin)?.size ?? 0) > 1 ||
        (stockClaims.get(r.stock)?.size ?? 0) > 1
      ) {
        rejected.push({
          yardCode: CODE,
          vin,
          reason:
            vin === null
              ? "Invalid VIN check digit or format."
              : (vinClaims.get(vin)?.size ?? 0) > 1 || (stockClaims.get(r.stock)?.size ?? 0) > 1
                ? "Conflicting duplicate VIN or stock claim."
                : "Invalid year, make, or model.",
          context: { stockNumber: isUsableFieldText(r.stock) ? r.stock : null },
        });
        continue;
      }

      cars.push({ yardCode: CODE, identityKey: `${vin}-${idx}`, row: r });
    }

    return { cars, rejected };
  },
  toVehicle(row, yard) {
    const vin = Engine.inventoryVinWithCheckDigit(row.vin, row.year);
    const year = parseValidVehicleYear(row.year);

    if (
      vin === null ||
      year === null ||
      !isUsableFieldText(row.make) ||
      !isUsableFieldText(row.model)
    ) {
      return Engine.VehicleResult.rejected("Invalid VIN or YMM.", vin ?? undefined);
    }

    return Engine.VehicleResult.accepted({
      source: "standardupic",
      vin,
      year,
      make: Engine.normalizeCanonicalMake(row.make),
      model: row.model,
      color: isUsableFieldText(row.color) ? row.color : null,
      stockNumber: isUsableFieldText(row.stock) ? row.stock : null,
      imageUrl: null,
      availableDate: parseUsSlashDateIsoDay(row.dateCreated),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: isUsableFieldText(row.row) ? row.row : null,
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
