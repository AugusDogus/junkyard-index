import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  STANDARD_VEHICLES_DATATABLE_INIT,
  acceptYardVehicle,
  assertCompleteHtml,
  assertSingleCanonicalLink,
  assertSingleVehiclesDataTable,
  decodeStrictHtmlText,
  extractStrictElements,
  extractTableSections,
  guardFailure,
  htmlPageRequest,
  yardDefinition,
  optionalCleanText,
  parseUsSlashDate,
  readTagAttribute,
} from "../platforms/html-table.ts";

const ORIGIN = "https://chasencarsauto.com";
const OWNER_URL = `${ORIGIN}/`;
const YARD_URL = `${ORIGIN}/visit-our-yard/`;
const CATALOG_URL = `${ORIGIN}/inventory/`;
const CODE = "tulsa";

const EXTRA_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["reg", "®"],
  ["copy", "©"],
  ["ndash", "-"],
  ["mdash", "-"],
  ["rsquo", "'"],
  ["hellip", "..."],
]);

const YARD = yardDefinition({
  source: "chasencars",
  code: CODE,
  name: "Chase N Cars",
  operator: "Chase N Cars Auto Parts",
  address: "6471 State Highway 66",
  city: "Tulsa",
  state: "OK",
  stateName: "Oklahoma",
  postalCode: "74131",
  lat: 36.0699802,
  lng: -96.0607632,
  websiteUrl: OWNER_URL,
  phone: "918-584-8483",
  email: "office@chasencarsauto.com",
  initialMinimumCount: 220,
});

interface ChasencarsRawRecord {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly engine: string;
  readonly color: string;
  readonly vin: string;
  readonly stock: string;
  readonly row: string;
  readonly arrived: string;
}

interface ChasencarsResolvedRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color: string | null;
  readonly stockNumber: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly engine: string | null;
}

function cleanText(raw: string): string {
  return decodeStrictHtmlText(raw, { extraEntities: EXTRA_ENTITIES });
}

function requiredText(raw: string): string | null {
  return /^0+$/u.test(raw.trim()) ? null : optionalCleanText(raw);
}

function verifyDocument(raw: string, canonicalUrl: string): string | null {
  const html = assertCompleteHtml(raw, "Chase N Cars", { requireBodyClose: true });
  assertSingleCanonicalLink(html, canonicalUrl, "Chase N Cars");
  const visible = cleanText(html).toLowerCase();
  const links = [...html.matchAll(/<a\b[^>]*>/giu)].map(([tag]) => readTagAttribute(tag, "href"));

  if (
    !["chase n cars", "6471 state highway 66", "tulsa, ok 74131"].every((v) =>
      visible.includes(v),
    ) ||
    !links.includes("tel:9185848483") ||
    !links.includes(CATALOG_URL) ||
    /(?:inventory|vehicle search)\s+(?:is\s+)?(?:disabled|archived|unavailable)/iu.test(visible)
  ) {
    return null;
  }

  return html;
}

function parseCatalog(raw: string, html: string) {
  if (/<iframe\b/iu.test(html)) {
    throw new Error("Chase N Cars inventory gained an unclassified external iframe.");
  }

  assertSingleVehiclesDataTable(
    raw,
    { kind: "exact", value: STANDARD_VEHICLES_DATATABLE_INIT },
    "Chase N Cars",
  );

  const tables = extractStrictElements(html, "table");

  if (tables.length !== 1 || readTagAttribute(tables[0]?.tag ?? "", "id") !== "vehicles") {
    throw new Error("Chase N Cars requires one complete #vehicles table.");
  }

  const { head, body } = extractTableSections(tables[0]?.body ?? "");

  if (
    extractStrictElements(head, "tr").length !== 1 ||
    head.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, "").trim().length > 0
  ) {
    throw new Error("Chase N Cars inventory header row is incomplete.");
  }

  const headings = extractStrictElements(head, "th").map((c) => cleanText(c.body));

  if (
    JSON.stringify(headings) !==
    JSON.stringify([
      "Year",
      "Make",
      "Model",
      "Engine",
      "Color",
      "VIN",
      "Stock#",
      "Row#",
      "Arrival Date",
    ])
  ) {
    throw new Error("Chase N Cars inventory headings changed.");
  }

  const rows = extractStrictElements(body, "tr");

  if (
    rows.length === 0 ||
    rows.length > 10_000 ||
    body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, "").trim().length > 0
  ) {
    throw new Error("Chase N Cars inventory rows are empty, oversized, or unclassified.");
  }

  const labels = [
    "Year",
    "Make",
    "Model",
    "Engine",
    "Color",
    "VIN",
    "StockNumber",
    "Row",
    "Arrived",
  ];

  const records = rows.map(({ body: rowBody }): ChasencarsRawRecord => {
    const cells = extractStrictElements(rowBody, "td");

    if (
      cells.length !== labels.length ||
      rowBody.replace(/<td\b[^>]*>[\s\S]*?<\/td\s*>/giu, "").trim().length > 0
    ) {
      throw new Error("Chase N Cars donor cells are incomplete.");
    }

    const values = cells.map(({ tag, body: cellBody }, index) => {
      if (readTagAttribute(tag, "data-label") !== labels[index] || /<[^>]*>/u.test(cellBody)) {
        throw new Error("Chase N Cars donor cell changed label or gained nested markup.");
      }

      const decoded = cleanText(cellBody);

      if (decoded.length > 500) {
        throw new Error("Chase N Cars donor field exceeded 500 chars.");
      }

      return decoded;
    });

    return {
      year: values[0] ?? "",
      make: values[1] ?? "",
      model: values[2] ?? "",
      engine: values[3] ?? "",
      color: values[4] ?? "",
      vin: values[5] ?? "",
      stock: values[6] ?? "",
      row: values[7] ?? "",
      arrived: values[8] ?? "",
    };
  });

  const updates = [...cleanText(html).matchAll(/Inventory Updated: (\d{2}\/\d{2}\/\d{2})/gu)];
  const updatedIso = parseUsSlashDate(updates[0]?.[1] ?? "", { requireTwoDigitYear: true });

  if (updates.length !== 1 || updatedIso === null) {
    throw new Error("Chase N Cars native update label changed or is invalid.");
  }

  return { updated: updatedIso, records };
}

function buildResolvedObservations(records: readonly ChasencarsRawRecord[], updatedIso: string) {
  const known = new Map<string, string>();

  for (const r of records) {
    const vin = Engine.inventoryVin(r.vin, r.year);

    if (vin !== null) known.set(r.vin.trim().toUpperCase(), vin);
  }

  const groups = new Map<string, { required: Set<string>; stocks: Set<string> }>();

  for (const r of records) {
    const vin = known.get(r.vin.trim().toUpperCase());

    if (vin === undefined) continue;

    const g = groups.get(vin) ?? { required: new Set<string>(), stocks: new Set<string>() };
    g.required.add(JSON.stringify([r.year, r.make, r.model]));
    const stock = optionalCleanText(r.stock);

    if (stock !== null) g.stocks.add(stock);
    groups.set(vin, g);
  }

  const stockOwners = new Map<string, Set<string>>();

  for (const [vin, g] of groups) {
    for (const stock of g.stocks) {
      const owners = stockOwners.get(stock) ?? new Set<string>();
      owners.add(vin);
      stockOwners.set(stock, owners);
    }
  }

  const conflicts = new Set<string>();

  for (const [vin, g] of groups) {
    if (
      g.required.size > 1 ||
      g.stocks.size > 1 ||
      [...g.stocks].some((stock) => (stockOwners.get(stock)?.size ?? 0) > 1)
    ) {
      conflicts.add(vin);
    }
  }

  const vehicles = new Map<
    string,
    {
      vin: string;
      year: number;
      make: string;
      model: string;
      color: string | null;
      stockNumber: string | null;
      row: string | null;
      availableDate: string | null;
      engine: string | null;
    }
  >();

  const rejected: Engine.RejectedRowObservation[] = [];

  for (const r of records) {
    const vin = Engine.inventoryVin(r.vin, r.year);
    const observed = known.get(r.vin.trim().toUpperCase()) ?? null;
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : null;
    const make = requiredText(r.make);
    const model = requiredText(r.model);

    if (
      vin === null ||
      year === null ||
      year < 1886 ||
      year > 2100 ||
      make === null ||
      model === null ||
      (observed !== null && conflicts.has(observed))
    ) {
      rejected.push({
        yardCode: CODE,
        vin: observed,
        reason:
          observed !== null && conflicts.has(observed)
            ? "Conflicting Chase N Cars VIN or stock."
            : "Incomplete Chase N Cars record.",
        context: {
          stockNumber: optionalCleanText(r.stock),
          partialVin: r.vin || null,
          year,
          make,
          model,
        },
      });
      continue;
    }

    const optional = {
      color: optionalCleanText(r.color) !== null ? Engine.normalizeCanonicalColor(r.color) : null,
      stockNumber: optionalCleanText(r.stock),
      row: /^0+$/u.test(r.row) ? null : optionalCleanText(r.row),
      availableDate: parseUsSlashDate(r.arrived, {
        requireTwoDigitYear: true,
        maxDateIso: updatedIso,
      }),
      engine: optionalCleanText(r.engine),
    };

    const existing = vehicles.get(vin);

    if (existing !== undefined) {
      for (const field of ["color", "stockNumber", "row", "availableDate", "engine"] as const) {
        if (existing[field] !== optional[field]) existing[field] = null;
      }

      continue;
    }

    vehicles.set(vin, {
      vin,
      year,
      make: Engine.normalizeCanonicalMake(make),
      model,
      ...optional,
    });
  }

  return {
    cars: [...vehicles.values()].map((row) => ({ yardCode: CODE, identityKey: row.vin, row })),
    rejected,
  };
}

export const CHASENCARS_SOURCE: Engine.SourceDefinition<ChasencarsResolvedRow> = {
  source: "chasencars",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 1_600, reason: "Chase N Cars 1.6s polite request spacing." },
      maxBodyBytes: {
        value: 2 * 1024 * 1024,
        reason: "Chase N Cars HTML pages stay within a 2 MiB bound.",
      },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Chase N Cars.",
      ),
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "chasencars:owner",
        kind: "owner-guard",
        url: OWNER_URL,
        yardCode: CODE,
      }),
    ],
    initialState: undefined,
  }),
  read(page, body) {
    if (page.kind === "owner-guard") {
      const html = verifyDocument(body.body, OWNER_URL);

      if (html === null) {
        return guardFailure(CODE, "Chase N Cars owner contact or scope changed.");
      }

      const visible = cleanText(html);

      if (
        !visible.includes("Simply bring your tools, remove the part yourself") ||
        !visible.includes("Search our yard inventory online!")
      ) {
        return guardFailure(CODE, "Chase N Cars own-yard donor assertion changed.");
      }

      return {
        next: [
          htmlPageRequest({
            key: "chasencars:yard",
            kind: "config-guard",
            url: YARD_URL,
            yardCode: CODE,
          }),
        ],
      };
    }

    if (page.kind === "config-guard") {
      const html = verifyDocument(body.body, YARD_URL);

      if (html === null) {
        return guardFailure(CODE, "Chase N Cars visit-our-yard contact changed.");
      }

      const visible = cleanText(html);

      if (
        !visible.includes("We are a U-pull It Salvage Yard located Tulsa, Oklahoma") ||
        !visible.includes("Bring your tools, pull the part yourself")
      ) {
        return guardFailure(CODE, "Chase N Cars physical yard ownership changed.");
      }

      return {
        next: [
          htmlPageRequest({
            key: "chasencars:inventory",
            kind: "listing",
            url: CATALOG_URL,
            yardCode: CODE,
          }),
        ],
      };
    }

    const html = verifyDocument(body.body, CATALOG_URL);

    if (html === null) {
      return guardFailure(CODE, "Chase N Cars catalog ownership changed.");
    }

    const catalog = parseCatalog(body.body, html);

    return buildResolvedObservations(catalog.records, catalog.updated);
  },
  toVehicle(r, yard) {
    return acceptYardVehicle(
      yard,
      { lat: 36.0699802, lng: -96.0607632 },
      {
        source: "chasencars",
        vin: r.vin,
        year: r.year,
        make: r.make,
        model: r.model,
        color: r.color,
        stockNumber: r.stockNumber,
        row: r.row,
        availableDate: r.availableDate,
        engine: r.engine,
        detailsUrl: CATALOG_URL,
      },
    );
  },
};
