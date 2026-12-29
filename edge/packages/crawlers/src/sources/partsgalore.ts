import * as Engine from "../engine/public.ts";
import {
  acceptYardVehicle,
  decodeStrictHtmlText,
  extractTableSections,
  htmlPageRequest,
  yardDefinition,
  parseIsoDateMidnight,
  readTagAttribute,
  stripHtmlRawText,
} from "../platforms/html-table.ts";

const ORIGIN = "https://parts-galore.com";
const INVENTORY_URL = `${ORIGIN}/inventory/`;
const PRICES_URL = `${ORIGIN}/parts-price-list/`;
const CODE = "PG-DETROIT";
const MAX_RECORDS = 10_000;

const EXTRA_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["ldquo", "\u201c"],
  ["rdquo", "\u201d"],
]);

const YARD = yardDefinition({
  source: "partsgalore",
  code: CODE,
  name: "Parts Galore - Detroit",
  operator: "Parts Galore",
  address: "11360 E 8 Mile Rd",
  city: "Detroit",
  state: "MI",
  stateName: "Michigan",
  postalCode: "48205",
  lat: 42.448375,
  lng: -83.00895,
  websiteUrl: `${ORIGIN}/`,
  phone: "313-245-2944",
  email: null,
  initialMinimumCount: 500,
});

interface PartsgaloreRow {
  readonly vin: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string;
  readonly yardDate: string;
  readonly row: string;
  readonly stockNumber: string;
}

function parseRowsSection(sectionHtml: string): string[][] {
  const matches = [...sectionHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)];

  if (matches.length * 2 !== [...sectionHtml.matchAll(/<\/?tr\b/giu)].length) {
    throw new Error("Parts Galore table has unclosed or nested <tr>.");
  }

  if (/<\/?(?:td|th)\b/iu.test(sectionHtml.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, ""))) {
    throw new Error("Parts Galore table has cells outside a row.");
  }

  return matches.map((match) => {
    const body = match[1] ?? "";

    const cells = [
      ...body.matchAll(/<(td|th)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>/giu),
    ];

    if (cells.length * 2 !== [...body.matchAll(/<\/?(?:td|th)\b/giu)].length) {
      throw new Error("Parts Galore table has unclosed or nested cell.");
    }

    if (cells.some((c) => /\b(?:colspan|rowspan)\s*=/iu.test(c[2] ?? ""))) {
      throw new Error("Parts Galore table has unexpected spanning cell.");
    }

    return cells.map((c) =>
      decodeStrictHtmlText(c[3] ?? "", {
        extraEntities: EXTRA_ENTITIES,
        brToSpace: true,
      }),
    );
  });
}

function parseAllDataTable(html: string): readonly (PartsgaloreRow | null)[] {
  const clean = stripHtmlRawText(html);

  const openings = [...clean.matchAll(/<table\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu)].filter(
    ([opening]) => readTagAttribute(opening, "id") === "alldata",
  );

  const opening = openings[0];

  if (openings.length !== 1 || opening === undefined) {
    throw new Error("Parts Galore expected exactly one <table id='alldata'>.");
  }

  const rest = clean.slice(opening.index + opening[0].length);
  const end = rest.search(/<\/table\s*>/iu);

  if (end < 0) {
    throw new Error("Parts Galore inventory table #alldata is unclosed.");
  }

  const { head, body } = extractTableSections(rest.slice(0, end));
  const headerRows = parseRowsSection(head);
  const header = headerRows[0];

  if (headerRows.length !== 1 || header === undefined) {
    throw new Error("Parts Galore expected exactly one header row.");
  }

  const names = header.map((v) => v.toLowerCase().replace(/[^a-z0-9]/gu, ""));

  if (new Set(names).size !== names.length) {
    throw new Error("Parts Galore #alldata has duplicate headers.");
  }

  for (const required of ["year", "make", "model", "vin"]) {
    if (!names.includes(required)) {
      throw new Error(`Parts Galore #alldata missing required header "${required}".`);
    }
  }

  const bodyRows = parseRowsSection(body);

  if (bodyRows.length === 0 || bodyRows.length > MAX_RECORDS) {
    throw new Error(
      `Parts Galore #alldata returned ${bodyRows.length} rows (expected 1..${MAX_RECORDS}).`,
    );
  }

  return bodyRows.map((cells) => {
    if (cells.length !== names.length) return null;
    const val = (name: string) => cells[names.indexOf(name)] ?? "";

    return {
      vin: val("vin"),
      year: val("year"),
      make: val("make"),
      model: val("model"),
      color: val("color"),
      yardDate: val("yarddate"),
      row: val("row"),
      stockNumber: val("stocknumber") || val("stock"),
    };
  });
}

export const PARTSGALORE_SOURCE: Engine.SourceDefinition<PartsgaloreRow> = {
  source: "partsgalore",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 1_100, reason: "Parts Galore 1.1s polite request spacing." },
      maxBodyBytes: {
        value: 5_000_000,
        reason: "Parts Galore single HTML catalog stays within 5 MB.",
      },
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "partsgalore:inventory",
        kind: "listing",
        url: INVENTORY_URL,
        yardCode: CODE,
      }),
    ],
    initialState: undefined,
  }),
  read(_page, body) {
    const parsed = parseAllDataTable(body.body);
    const cars: Engine.RawRowObservation<PartsgaloreRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (let i = 0; i < parsed.length; i += 1) {
      const row = parsed[i];

      if (row === null || row === undefined) {
        rejected.push({
          yardCode: CODE,
          vin: null,
          reason: "Malformed Parts Galore row column count.",
        });
        continue;
      }

      const obsVin = Engine.inventoryVin(row.vin, row.year);
      cars.push({
        yardCode: CODE,
        identityKey: obsVin ?? (row.vin.trim().toUpperCase() || `row-${i}`),
        row,
      });
    }

    return { cars, rejected };
  },
  toVehicle(r, yard) {
    const vin = Engine.inventoryVin(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : 0;
    const make = r.make.trim();
    const model = r.model.trim();

    if (vin === null || year <= 0 || make.length === 0 || model.length === 0) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN." : "Incomplete Parts Galore record.",
        vin ?? undefined,
        {
          stockNumber: r.stockNumber.trim() || null,
          partialVin: r.vin || null,
          year: year > 0 ? year : null,
          make: make || null,
          model: model || null,
        },
      );
    }

    return acceptYardVehicle(
      yard,
      { lat: 42.448375, lng: -83.00895 },
      {
        source: "partsgalore",
        vin,
        year,
        make: Engine.normalizeCanonicalMake(make),
        model,
        color: Engine.normalizeCanonicalColor(r.color),
        stockNumber: r.stockNumber.trim() || null,
        availableDate: parseIsoDateMidnight(r.yardDate),
        row: r.row.trim() || null,
        pricesUrl: PRICES_URL,
      },
    );
  },
};
