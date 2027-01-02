import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  acceptYardVehicle,
  decodeLenientHtmlText,
  isRepeatedCharVin,
  isUsableText,
  htmlPageRequest,
  yardDefinition,
  parseUsSlashDate,
  resolveTableRows,
} from "../platforms/html-table.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://centralfloridapickandpay.com";
const CATALOG_URL = `${ORIGIN}/vehicle-inventory/`;
const CODE = "orlando";

const EXPECTED_HEADERS = [
  "year",
  "make",
  "model",
  "color",
  "engine",
  "row",
  "arrival date",
  "vin",
] as const;

const YARD = yardDefinition({
  source: "cfpickandpay",
  code: CODE,
  name: "Central Florida Pick & Pay",
  operator: "Central Florida Pick & Pay",
  address: "10694 Cosmonaut Blvd",
  city: "Orlando",
  state: "FL",
  stateName: "Florida",
  postalCode: "32824",
  lat: 28.4140508,
  lng: -81.3797208,
  websiteUrl: `${ORIGIN}/`,
  phone: "(407) 624-3900",
  email: "hello@centralfloridapickandpay.com",
  initialMinimumCount: 428,
});

interface CfpickandpayRow {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string;
  readonly engine: string;
  readonly row: string;
  readonly arrived: string;
  readonly vin: string;
}

function parseInventory(html: string): readonly CfpickandpayRow[] {
  const tableMatch = /<table\b[^>]*\bid=["']vehicles["'][^>]*>([\s\S]*?)<\/table>/iu.exec(html);

  if (tableMatch?.[1] === undefined) {
    throw new Error('Central Florida Pick & Pay lost expected <table id="vehicles">.');
  }

  const tableHtml = tableMatch[1];
  const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/iu.exec(tableHtml);

  if (theadMatch?.[1] === undefined) {
    throw new Error("Central Florida Pick & Pay inventory table lost <thead>.");
  }

  const headers = [...theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/giu)].map((m) =>
    decodeLenientHtmlText(m[1] ?? "").toLowerCase(),
  );

  if (
    headers.length !== EXPECTED_HEADERS.length ||
    EXPECTED_HEADERS.some((expected, i) => headers[i] !== expected)
  ) {
    throw new Error(`Central Florida Pick & Pay table columns changed (${headers.join(", ")}).`);
  }

  const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/iu.exec(tableHtml);

  if (tbodyMatch?.[1] === undefined) {
    throw new Error("Central Florida Pick & Pay inventory table lost <tbody>.");
  }

  const rowMatches = [...tbodyMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];

  if (rowMatches.length === 0) {
    throw new Error("Central Florida Pick & Pay inventory table returned zero rows.");
  }

  return rowMatches.map((match, index) => {
    const cells = [...(match[1] ?? "").matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/giu)].map((c) =>
      decodeLenientHtmlText(c[1] ?? ""),
    );

    if (cells.length !== EXPECTED_HEADERS.length) {
      throw new Error(
        `Central Florida Pick & Pay row ${index + 1} returned ${cells.length}/${EXPECTED_HEADERS.length} cells.`,
      );
    }

    return {
      year: cells[0] ?? "",
      make: cells[1] ?? "",
      model: cells[2] ?? "",
      color: cells[3] ?? "",
      engine: cells[4] ?? "",
      row: cells[5] ?? "",
      arrived: cells[6] ?? "",
      vin: (cells[7] ?? "").toUpperCase(),
    };
  });
}

export const CFPICKANDPAY_SOURCE: Engine.SourceDefinition<CfpickandpayRow> = {
  source: "cfpickandpay",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "mozilla-minimal",
    limits: {
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Central Florida Pick & Pay.",
      ),
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "cfpickandpay:inventory",
        kind: "listing",
        url: CATALOG_URL,
        yardCode: CODE,
        deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
        extraHeaders: { "cache-control": "no-cache" },
      }),
    ],
    initialState: undefined,
  }),
  read(_page, body) {
    const rows = parseInventory(body.body);

    return resolveTableRows({
      yardCode: CODE,
      rows,
      extractVin: (r) => Engine.inventoryVinWithCheckDigit(r.vin, r.year),
      claimKey: (r) => JSON.stringify([r.year, r.make, r.model]),
      sort: (a, b) => {
        const dateA = parseUsSlashDate(a.arrived, { allowSingleDigit: true }) ?? "";
        const dateB = parseUsSlashDate(b.arrived, { allowSingleDigit: true }) ?? "";

        return dateB.localeCompare(dateA) || a.row.localeCompare(b.row);
      },
    });
  },
  toVehicle(r, yard) {
    const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;

    if (
      vin === null ||
      isRepeatedCharVin(vin) ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      !isUsableText(r.make) ||
      !isUsableText(r.model)
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN." : "Invalid YMM.",
        vin ?? undefined,
        {
          partialVin: r.vin || null,
          year: Number.isInteger(year) ? year : null,
          make: r.make || null,
          model: r.model || null,
        },
      );
    }

    return acceptYardVehicle(
      yard,
      { lat: 28.4140508, lng: -81.3797208 },
      {
        source: "cfpickandpay",
        vin,
        year,
        make: Engine.normalizeCanonicalMake(r.make),
        model: r.model,
        color: isUsableText(r.color) ? r.color : null,
        availableDate: parseUsSlashDate(r.arrived, { allowSingleDigit: true }),
        row: isUsableText(r.row) ? r.row : null,
        detailsUrl: CATALOG_URL,
        engine: isUsableText(r.engine) ? r.engine : null,
      },
    );
  },
};
