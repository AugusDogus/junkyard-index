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

const ORIGIN = "https://route34upullm.com";
const CATALOG_URL = `${ORIGIN}/inventory/`;
const CODE = "auburn";

const EXPECTED_HEADERS = ["year", "make", "model", "vin", "color", "row", "arrival date"] as const;

const YARD = yardDefinition({
  source: "route34",
  code: CODE,
  name: "Route 34 U-PULL-M",
  operator: "Route 34 U-PULL-M",
  address: "6983 North Street Road",
  city: "Auburn",
  state: "NY",
  stateName: "New York",
  postalCode: "13021",
  lat: 42.956061,
  lng: -76.564574,
  websiteUrl: `${ORIGIN}/`,
  phone: "(315) 252-3006",
  email: "route34upullm@gmail.com",
  initialMinimumCount: 110,
});

interface Route34Row {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly color: string;
  readonly row: string;
  readonly arrived: string;
}

function parseInventory(html: string): readonly Route34Row[] {
  const tableMatch = /<table\b[^>]*\bid=["']crush-inventory["'][^>]*>([\s\S]*?)<\/table>/iu.exec(
    html,
  );

  if (tableMatch?.[1] === undefined) {
    throw new Error('Route 34 U-PULL-M lost expected <table id="crush-inventory">.');
  }

  const tableHtml = tableMatch[1];
  const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/iu.exec(tableHtml);

  if (theadMatch?.[1] === undefined) {
    throw new Error("Route 34 U-PULL-M inventory table lost <thead>.");
  }

  const headers = [...theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/giu)].map((m) =>
    decodeLenientHtmlText(m[1] ?? "").toLowerCase(),
  );

  if (
    headers.length !== EXPECTED_HEADERS.length ||
    EXPECTED_HEADERS.some((expected, i) => headers[i] !== expected)
  ) {
    throw new Error(`Route 34 U-PULL-M table columns changed (${headers.join(", ")}).`);
  }

  const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/iu.exec(tableHtml);

  if (tbodyMatch?.[1] === undefined) {
    throw new Error("Route 34 U-PULL-M inventory table lost <tbody>.");
  }

  const rowMatches = [...tbodyMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];

  if (rowMatches.length === 0) {
    throw new Error("Route 34 U-PULL-M inventory table returned zero rows.");
  }

  return rowMatches.map((match, index) => {
    const cells = [...(match[1] ?? "").matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/giu)].map((c) =>
      decodeLenientHtmlText(c[1] ?? ""),
    );

    if (cells.length !== EXPECTED_HEADERS.length) {
      throw new Error(
        `Route 34 U-PULL-M row ${index + 1} returned ${cells.length}/${EXPECTED_HEADERS.length} cells.`,
      );
    }

    return {
      year: cells[0] ?? "",
      make: cells[1] ?? "",
      model: cells[2] ?? "",
      vin: (cells[3] ?? "").toUpperCase(),
      color: cells[4] ?? "",
      row: cells[5] ?? "",
      arrived: cells[6] ?? "",
    };
  });
}

export const ROUTE34_SOURCE: Engine.SourceDefinition<Route34Row> = {
  source: "route34",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "mozilla-minimal",
    limits: {
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Route 34.",
      ),
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "route34:inventory",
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
      { lat: 42.956061, lng: -76.564574 },
      {
        source: "route34",
        vin,
        year,
        make: Engine.normalizeCanonicalMake(r.make),
        model: r.model,
        color: isUsableText(r.color) ? r.color : null,
        availableDate: parseUsSlashDate(r.arrived, { allowSingleDigit: true }),
        row: isUsableText(r.row) ? r.row : null,
        detailsUrl: CATALOG_URL,
      },
    );
  },
};
