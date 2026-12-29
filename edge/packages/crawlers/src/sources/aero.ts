import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  STANDARD_VEHICLES_DATATABLE_INIT,
  acceptYardVehicle,
  assertCompleteHtml,
  assertSingleVehiclesDataTable,
  decodeStrictHtmlText,
  extractTableSections,
  guardFailure,
  htmlPageRequest,
  yardDefinition,
  parseUsSlashDate,
  readTagAttribute,
  resolveTableRows,
} from "../platforms/html-table.ts";

const ORIGIN = "https://aeroautosalvage.com";
const INVENTORY_URL = `${ORIGIN}/vehicle-inventory/`;
const CODE = "shreveport";

const YARD = yardDefinition({
  source: "aero",
  code: CODE,
  name: "Aero Auto Parts",
  operator: "Aero Auto Parts LLC",
  address: "707 Aero Drive",
  city: "Shreveport",
  state: "LA",
  stateName: "Louisiana",
  postalCode: "71107",
  lat: 32.528713,
  lng: -93.7699419,
  websiteUrl: INVENTORY_URL,
  phone: "318-227-1010",
  email: null,
  initialMinimumCount: 43,
});

const ALLOWED_COLORS = new Set([
  "Beige",
  "Black",
  "Blue",
  "Bronze",
  "Brown",
  "Burgundy",
  "Champagne",
  "Charcoal",
  "Copper",
  "Gold",
  "Gray",
  "Green",
  "Maroon",
  "Multi",
  "Orange",
  "Pewter",
  "Pink",
  "Purple",
  "Red",
  "Silver",
  "Tan",
  "Teal",
  "Violet",
  "White",
  "Yellow",
]);

type AeroControl = {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly engine: string;
  readonly color: string;
  readonly stock: string;
  readonly row: string;
};

interface AeroRow extends AeroControl {
  readonly vin: string;
  readonly arrived: string;
  readonly images: readonly string[];
}

type AeroState = {
  readonly controls: readonly AeroControl[];
};

function controlKey(r: AeroControl): string {
  return JSON.stringify([r.year, r.make, r.model, r.engine, r.color, r.stock, r.row]);
}

function parseStock(raw: string): string | null {
  return /^STK\d{6}$/u.test(raw) ? raw : null;
}

function extractVehiclesTableRows(html: string, expectedHeaders: readonly string[]): string[] {
  const clean = assertCompleteHtml(html, "Aero");

  const openings = [...clean.matchAll(/<table\b[^>]*>/giu)].filter(
    ([tag]) => readTagAttribute(tag, "id") === "vehicles",
  );

  const tables = [...clean.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table\s*>/giu)].filter(
    (m) => readTagAttribute(m[0].slice(0, m[0].indexOf(">") + 1), "id") === "vehicles",
  );

  const content = tables[0]?.[2];

  if (openings.length !== 1 || tables.length !== 1 || content === undefined) {
    throw new Error("Expected one complete Aero #vehicles table.");
  }

  const { head, body } = extractTableSections(content);
  const headingRow = /^\s*<tr\b[^>]*>([\s\S]*?)<\/tr>\s*$/iu.exec(head)?.[1];

  const headings =
    headingRow === undefined ? [] : [...headingRow.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/giu)];

  if (
    headings.length !== expectedHeaders.length ||
    headings.some((m, i) => decodeStrictHtmlText(m[1] ?? "") !== expectedHeaders[i]) ||
    (headingRow?.replace(/<th\b[^>]*>[\s\S]*?<\/th>/giu, "").trim().length ?? 0) > 0
  ) {
    throw new Error("Aero inventory table headings changed.");
  }

  const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];

  if (
    rows.length === 0 ||
    rows.length > 10_000 ||
    body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/giu, "").trim().length > 0 ||
    rows.some((m) => /<\/?tr\b/iu.test(m[1] ?? ""))
  ) {
    throw new Error("Aero inventory rows are empty, incomplete, or oversized.");
  }

  return rows.map((m) => m[1] ?? "");
}

function extractLabeledCells(rowHtml: string, labels: readonly string[]): string[] {
  const parts = rowHtml.trim().split(/(?=<td\b)/iu);

  if (parts.length !== labels.length) {
    throw new Error("Aero inventory cell count changed.");
  }

  return parts.map((part, index) => {
    const match = /^(<td\b[^>]*>)([\s\S]*)$/iu.exec(part);
    const tag = match?.[1];
    const label = labels[index];
    const raw = match?.[2];

    if (tag === undefined || raw === undefined || readTagAttribute(tag, "data-label") !== label) {
      throw new Error(`Missing or reordered Aero inventory cell ${String(label)}.`);
    }

    if (label !== "Img" && !/<\/td>\s*$/iu.test(raw)) {
      throw new Error(`Unclosed Aero descriptive cell ${String(label)}.`);
    }

    const value = raw.replace(/<\/td>\s*$/iu, "");

    if (/<\/?(?:td|th|tr)\b/iu.test(value)) {
      throw new Error("Unexpected nested Aero inventory cell.");
    }

    return value;
  });
}

function parseControlFields(fields: readonly string[]): AeroControl {
  return {
    year: decodeStrictHtmlText(fields[0] ?? ""),
    make: decodeStrictHtmlText(fields[1] ?? ""),
    model: decodeStrictHtmlText(fields[2] ?? ""),
    engine: decodeStrictHtmlText(fields[3] ?? ""),
    color: decodeStrictHtmlText(fields[4] ?? ""),
    stock: decodeStrictHtmlText(fields[5] ?? ""),
    row: decodeStrictHtmlText(fields[6] ?? ""),
  };
}

export const AERO_SOURCE: Engine.SourceDefinition<AeroRow, AeroState | null> = {
  source: "aero",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 1_600, reason: "Aero 1.6s polite request spacing." },
      maxBodyBytes: { value: 2_000_000, reason: "Aero HTML pages stay within a 2 MB bound." },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Aero.",
      ),
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "aero:owner",
        kind: "owner-guard",
        url: `${ORIGIN}/`,
        yardCode: CODE,
      }),
    ],
    initialState: null,
  }),
  read(page, body, ctx) {
    const html = body.body;

    if (page.kind === "owner-guard") {
      const clean = assertCompleteHtml(html, "Aero home");
      const plain = clean.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

      if (
        !plain.includes("Aero Auto Parts LLC is not affiliated with UAPI") ||
        !plain.includes("standalone location") ||
        !plain.includes("318-227-1010")
      ) {
        return guardFailure(CODE, "Aero homepage ownership identity changed.");
      }

      const controls = extractVehiclesTableRows(html, [
        "Year",
        "Make",
        "Model",
        "Engine",
        "Color",
        "Stock #",
        "Row",
      ]).map((row) =>
        parseControlFields(
          extractLabeledCells(row, [
            "Year",
            "Make",
            "Model",
            "Engine",
            "Color",
            "StockNumber",
            "Row",
          ]),
        ),
      );

      return {
        state: { controls },
        next: [
          htmlPageRequest({
            key: "aero:directions",
            kind: "config-guard",
            url: `${ORIGIN}/directions/`,
            yardCode: CODE,
          }),
        ],
      };
    }

    if (page.kind === "config-guard") {
      const clean = assertCompleteHtml(html, "Aero directions");
      const plain = clean.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

      if (
        !plain.includes("Aero Auto Salvage is located at 707 Aero Drive, Shreveport LA 71107") ||
        !html.includes("https://maps.app.goo.gl/6znwuqWSmu21Fy1YA")
      ) {
        return guardFailure(CODE, "Aero directions address or business pin changed.");
      }

      return {
        next: [
          htmlPageRequest({
            key: "aero:inventory",
            kind: "listing",
            url: INVENTORY_URL,
            yardCode: CODE,
          }),
        ],
      };
    }

    assertSingleVehiclesDataTable(
      html,
      { kind: "exact", value: STANDARD_VEHICLES_DATATABLE_INIT },
      "Aero",
    );

    const rows = extractVehiclesTableRows(html, [
      "Year",
      "Make",
      "Model",
      "Engine",
      "Color",
      "VIN",
      "Stock#",
      "Row#",
      "Arrival Date",
      "Img",
      "Img",
      "Img",
      "Img",
      "Img",
    ]).map((rowHtml): AeroRow => {
      const fields = extractLabeledCells(rowHtml, [
        "Year",
        "Make",
        "Model",
        "Engine",
        "Color",
        "VIN",
        "StockNumber",
        "Row",
        "Arrived",
        "Img",
        "Img",
        "Img",
        "Img",
        "Img",
      ]);

      return {
        ...parseControlFields([...fields.slice(0, 5), ...fields.slice(6, 8)]),
        vin: decodeStrictHtmlText(fields[5] ?? ""),
        arrived: decodeStrictHtmlText(fields[8] ?? ""),
        images: fields.slice(9).flatMap((cell) =>
          [...cell.matchAll(/<a\b[^>]*>/giu)].flatMap(([tag]) => {
            const href = readTagAttribute(tag, "href");

            return href === null ? [] : [decodeStrictHtmlText(href)];
          }),
        ),
      };
    });

    const stocks = new Set<string>();
    const controlBag = new Map<string, number>();

    for (const r of rows) {
      const stock = parseStock(r.stock);

      if (stock !== null && stocks.has(stock)) {
        throw new Error("Aero catalog lists one stock number on more than one row.");
      }

      if (stock !== null) stocks.add(stock);
      const k = controlKey(r);
      controlBag.set(k, (controlBag.get(k) ?? 0) + 1);
    }

    const seenControlStocks = new Set<string>();

    for (const control of ctx.state?.controls ?? []) {
      const stock = parseStock(control.stock);
      const k = controlKey(control);
      const rem = controlBag.get(k) ?? 0;

      if ((stock !== null && seenControlStocks.has(stock)) || rem === 0) {
        throw new Error("Aero catalog failed to recover unique homepage arrival controls.");
      }

      if (stock !== null) seenControlStocks.add(stock);
      controlBag.set(k, rem - 1);
    }

    const resolved = resolveTableRows({
      yardCode: CODE,
      rows,
      extractVin: (r) => Engine.inventoryVin(r.vin, r.year),
      claimKey: (r) => JSON.stringify(r),
      extractStock: (r) => parseStock(r.stock),
      rejectDuplicateVinEvenIfIdentical: true,
    });

    return { ...resolved, state: null };
  },
  toVehicle(r, yard) {
    const vin = Engine.inventoryVin(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;
    const make = Engine.normalizeCanonicalMake(r.make);
    const model = r.model.trim();
    const color = Engine.normalizeCanonicalColor(r.color);
    const stockNumber = parseStock(r.stock);
    const inconsistentModel = make === "BMW" && /^bel\s*air$/iu.test(model);

    if (
      vin === null ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      make.length === 0 ||
      /^(?:other|unknown)$/iu.test(make) ||
      model.length === 0 ||
      /^(?:other|unknown)$/iu.test(model) ||
      inconsistentModel
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN." : "Incomplete or inconsistent Aero record.",
        vin ?? undefined,
        {
          stockNumber,
          partialVin: r.vin || null,
          year: Number.isInteger(year) ? year : null,
          make: make || null,
          model: model || null,
        },
      );
    }

    const imageUrl =
      r.images.flatMap((raw) => {
        const url = URL.parse(raw, ORIGIN);

        const photoStock =
          url !== null
            ? /^\/inventoryphotos\/(STK\d{6})(?:-[A-D])?\.jpe?g$/u.exec(url.pathname)?.[1]
            : undefined;

        return url !== null &&
          url.origin === ORIGIN &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          photoStock !== undefined &&
          (stockNumber === null || photoStock === stockNumber)
          ? [url.href]
          : [];
      })[0] ?? null;

    return acceptYardVehicle(
      yard,
      { lat: 32.528713, lng: -93.7699419 },
      {
        source: "aero",
        vin,
        year,
        make,
        model,
        color: color !== null && ALLOWED_COLORS.has(color) ? color : null,
        stockNumber,
        imageUrl,
        availableDate: parseUsSlashDate(r.arrived, {
          requireTwoDigitYear: true,
          format: "iso-midnight",
        }),
        row: /^[1-9]\d*$/u.test(r.row) ? r.row : null,
        detailsUrl: INVENTORY_URL,
        engine: r.engine.trim() || null,
      },
    );
  },
};
