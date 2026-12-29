import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  STANDARD_VEHICLES_DATATABLE_INIT,
  UNKNOWN_TEXT_RE,
  acceptYardVehicle,
  assertCompleteHtml,
  assertSingleVehiclesDataTable,
  extractTableSections,
  formatUtcDate,
  hasHtmlContinuationControls,
  guardFailure,
  htmlPageRequest,
  yardDefinition,
  parseUsSlashDate,
  readTagAttribute,
  resolveTableRows,
} from "../platforms/html-table.ts";

const ORIGIN = "https://ifipull.com";
const INVENTORY_URL = `${ORIGIN}/inventory/`;

const MAP_URL =
  "https://www.google.com/maps/place/3015+N+15th+E,+Idaho+Falls,+ID+83401/@43.5230819,-112.0083947,17z/data=!3m1!4b1!4m5!3m4!1s0x53545c3122d97643:0xc45fa1630189e98c!8m2!3d43.523078!4d-112.006206";

const CODE = "idaho-falls";

const YARD = yardDefinition({
  source: "idipull",
  code: CODE,
  name: "iPull by Intermountain Auto",
  operator: "Intermountain Auto",
  address: "3015 N 15th E",
  city: "Idaho Falls",
  state: "ID",
  stateName: "Idaho",
  postalCode: "83401",
  lat: 43.523078,
  lng: -112.006206,
  websiteUrl: INVENTORY_URL,
  phone: "208-524-4461",
  email: "info@ifipull.com",
  initialMinimumCount: 178,
});

const COLUMNS = [
  ["Year", "Year"],
  ["Make", "Make"],
  ["Model", "Model"],
  ["Reference", "Reference"],
  ["VIN", "VIN"],
  ["Color", "Color"],
  ["StockNumber", "Stock #"],
  ["Row", "Vehicle Row"],
  ["Arrived", "Arrival Date"],
] as const;

const COLOR_RE = /^[a-z]+(?:[ /-][a-z]+)*$/iu;

interface IdipullRow {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly reference: string;
  readonly vin: string;
  readonly color: string;
  readonly stockNumber: string;
  readonly row: string;
  readonly arrivalDate: string;
  readonly updated: string;
}

function cleanText(raw: string): string {
  return raw
    .replace(/<[^>]*>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

function verifyOwnerDocument(raw: string): string | null {
  const html = assertCompleteHtml(raw, "Idaho Falls");
  const plain = cleanText(html);
  const links = [...html.matchAll(/<a\b[^>]*>/giu)].map(([tag]) => readTagAttribute(tag, "href"));

  if (
    !links.includes(MAP_URL) ||
    !links.includes("tel:2085244461") ||
    !plain.includes("3015 N 15th E Idaho Falls, ID 83401")
  ) {
    return null;
  }

  return html;
}

function parseInventoryRows(raw: string, html: string): readonly Omit<IdipullRow, "updated">[] {
  assertSingleVehiclesDataTable(
    raw,
    { kind: "exact", value: STANDARD_VEHICLES_DATATABLE_INIT },
    "Idaho Falls",
    (script) => /#vehicles|\b(?:dataTable|DataTable|serverSide)\b/u.test(script),
  );

  if (
    hasHtmlContinuationControls(html, {
      baseUrl: INVENTORY_URL,
      origin: ORIGIN,
      inventoryPathRe: /^\/inventory(?:\/|$)/u,
      checkPaginationClasses: true,
    })
  ) {
    throw new Error("Idaho Falls exposes an unprocessed inventory filter or pagination control.");
  }

  const tables = [...html.matchAll(/(<table\b[^>]*>)([\s\S]*?)<\/table\s*>/giu)].filter(
    (m) => readTagAttribute(m[1] ?? "", "id") === "vehicles",
  );

  const openings = [...html.matchAll(/<table\b[^>]*>/giu)].filter(
    ([tag]) => readTagAttribute(tag, "id") === "vehicles",
  );

  const tableBody = tables[0]?.[2];

  if (tables.length !== 1 || openings.length !== 1 || tableBody === undefined) {
    throw new Error("Expected one complete Idaho Falls #vehicles table.");
  }

  const { head, body } = extractTableSections(tableBody);
  const heading = /^\s*<tr\b[^>]*>([\s\S]*?)<\/tr\s*>\s*$/iu.exec(head)?.[1];
  const headings = [...(heading ?? "").matchAll(/<th\b[^>]*>([\s\S]*?)<\/th\s*>/giu)];

  if (
    headings.length !== COLUMNS.length ||
    headings.some((cell, index) => cleanText(cell[1] ?? "") !== COLUMNS[index]?.[1]) ||
    (heading?.replace(/<th\b[^>]*>[\s\S]*?<\/th\s*>/giu, "").trim().length ?? 0) > 0
  ) {
    throw new Error("Idaho Falls inventory columns changed.");
  }

  const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)];

  if (
    rows.length === 0 ||
    rows.length > 10_000 ||
    body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, "").trim().length > 0
  ) {
    throw new Error("Idaho Falls inventory rows are empty, oversized, or incomplete.");
  }

  return rows.map((row) => {
    const content = row[1] ?? "";
    const cells = [...content.matchAll(/(<td\b[^>]*>)([\s\S]*?)<\/td\s*>/giu)];

    if (
      cells.length !== COLUMNS.length ||
      content.replace(/<td\b[^>]*>[\s\S]*?<\/td\s*>/giu, "").trim().length > 0
    ) {
      throw new Error("Idaho Falls donor cells are missing or nested.");
    }

    const fields = cells.map((cell, index) => {
      const value = cell[2] ?? "";

      if (
        readTagAttribute(cell[1] ?? "", "data-label") !== COLUMNS[index]?.[0] ||
        /[<>]/u.test(value) ||
        value.length > 500
      ) {
        throw new Error(
          "Idaho Falls donor cell labels changed, contain markup, or exceed 500 chars.",
        );
      }

      return cleanText(value);
    });

    return {
      year: fields[0] ?? "",
      make: fields[1] ?? "",
      model: fields[2] ?? "",
      reference: fields[3] ?? "",
      vin: fields[4] ?? "",
      color: fields[5] ?? "",
      stockNumber: fields[6] ?? "",
      row: fields[7] ?? "",
      arrivalDate: fields[8] ?? "",
    };
  });
}

export const IDIPULL_SOURCE: Engine.SourceDefinition<IdipullRow> = {
  source: "idipull",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "browser",
    limits: {
      spacingMs: { value: 1_600, reason: "Idaho Falls 1.6s polite request spacing." },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Idaho Falls.",
      ),
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "idipull:owner",
        kind: "owner-guard",
        url: `${ORIGIN}/`,
        yardCode: CODE,
      }),
    ],
    initialState: undefined,
  }),
  read(page, body) {
    const html = verifyOwnerDocument(body.body);

    if (html === null) {
      return guardFailure(CODE, "Idaho Falls physical address, map pin, or phone changed.");
    }

    if (page.kind === "owner-guard") {
      const plain = cleanText(html);

      const hasInventoryLink = [...html.matchAll(/<a\b[^>]*>/giu)].some(
        ([tag]) => readTagAttribute(tag, "href") === INVENTORY_URL,
      );

      if (
        !plain.includes(
          "Search our in-stock vehicles to ensure you find the part you need. Updated daily.",
        ) ||
        !plain.includes("Bring your own tools and pull your own parts.") ||
        !hasInventoryLink
      ) {
        return guardFailure(CODE, "Idaho Falls self-service inventory confirmation changed.");
      }

      return {
        next: [
          htmlPageRequest({
            key: "idipull:inventory",
            kind: "listing",
            url: INVENTORY_URL,
            yardCode: CODE,
          }),
        ],
      };
    }

    const baseRecords = parseInventoryRows(body.body, html);
    const stamps = [...html.matchAll(/\bUpdated:\s*(\d{2}\/\d{2}\/\d{2})\b/gu)];
    const updated = parseUsSlashDate(stamps[0]?.[1] ?? "", { requireTwoDigitYear: true });

    if (stamps.length !== 1 || updated === null) {
      throw new Error("Idaho Falls inventory update label is missing, ambiguous, or invalid.");
    }

    const today = formatUtcDate(body.fetchedAt);
    const cutoff = formatUtcDate(Date.parse(`${today}T00:00:00.000Z`) - 60 * 86_400_000);

    if (updated > today) {
      throw new Error(`Idaho Falls update label ${updated} is future-dated relative to ${today}.`);
    }

    const records: IdipullRow[] = baseRecords.map((r) => ({ ...r, updated }));

    const resolved = resolveTableRows({
      yardCode: CODE,
      rows: records,
      extractVin: (r) => Engine.inventoryVin(r.vin, r.year),
      claimKey: (r) =>
        JSON.stringify([
          r.year,
          r.make,
          r.model,
          r.reference,
          r.vin,
          r.color,
          r.stockNumber,
          r.row,
          r.arrivalDate,
        ]),
    });

    // Fail closed if a single stock number appears across distinct accepted VINs.
    const stocks = new Map<string, string>();
    let hasRecentArrival = false;

    for (const obs of resolved.cars) {
      const result = IDIPULL_SOURCE.toVehicle(obs.row, YARD);

      if (Engine.VehicleResult.$is("Accepted")(result)) {
        const stock = result.vehicle.stockNumber;

        if (stock !== null) {
          const prevVin = stocks.get(stock);

          if (prevVin !== undefined && prevVin !== result.vehicle.vin) {
            throw new Error(`Idaho Falls repeats native stock ${stock} across different VINs.`);
          }

          stocks.set(stock, result.vehicle.vin);
        }

        const arrived = result.vehicle.availableDate;

        if (arrived !== null && arrived <= updated && arrived <= today && arrived >= cutoff) {
          hasRecentArrival = true;
        }
      }
    }

    if (!hasRecentArrival) {
      throw new Error("Idaho Falls has no admitted arrival within the last 60 days.");
    }

    return resolved;
  },
  toVehicle(r, yard) {
    const obs = Engine.inventoryVin(r.vin, r.year);
    const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;
    const make = Engine.normalizeCanonicalMake(r.make);
    const model = r.model.trim();

    if (
      vin === null ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      make.length === 0 ||
      UNKNOWN_TEXT_RE.test(make) ||
      model.length === 0 ||
      UNKNOWN_TEXT_RE.test(model)
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN or check digit." : "Invalid YMM.",
        obs ?? undefined,
        {
          stockNumber: /^STK\d{6}$/u.test(r.stockNumber) ? r.stockNumber : null,
          partialVin: r.vin || null,
          year: Number.isInteger(year) ? year : null,
          make: make || null,
          model: model || null,
        },
      );
    }

    return acceptYardVehicle(
      yard,
      { lat: 43.523078, lng: -112.006206 },
      {
        source: "idipull",
        vin,
        year,
        make,
        model,
        color:
          COLOR_RE.test(r.color) && !UNKNOWN_TEXT_RE.test(r.color)
            ? Engine.normalizeCanonicalColor(r.color)
            : null,
        stockNumber: /^STK\d{6}$/u.test(r.stockNumber) ? r.stockNumber : null,
        row: /^\d{1,4}$/u.test(r.row) ? r.row : null,
        availableDate: parseUsSlashDate(r.arrivalDate, {
          requireTwoDigitYear: true,
          maxDateIso: r.updated,
        }),
        detailsUrl: INVENTORY_URL,
      },
    );
  },
};
