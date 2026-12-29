import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  acceptYardVehicle,
  assertCompleteHtml,
  assertSingleCanonicalLink,
  assertSingleVehiclesDataTable,
  decodeStrictHtmlText,
  extractTableSections,
  guardFailure,
  htmlPageRequest,
  yardDefinition,
  optionalCleanText,
  parseUsSlashDate,
  readTagAttribute,
} from "../platforms/html-table.ts";

const ORIGIN = "https://meeksrecycling.com";
const INVENTORY_URL = `${ORIGIN}/pic-and-pull-inventory/`;
const FULL_INVENTORY_URL = `${ORIGIN}/pic-and-pull/`;
const CODE = "martinsville";

const MEEKS_DATATABLE_RE =
  /^\$\(document\)\.ready\(function\(\)\{\$\("#vehicles"\)\.dataTable\(\{"LengthChange":true,"iDisplayLength":(?:-1|[1-9]\d{0,3}),"Info":true,responsive:true,"AutoWidth":true,"pagingType":"full_numbers","order":\[\[(?:[0-9]|10),"(?:asc|desc)"\]\]\}\);\}\);$/u;

const YARD = yardDefinition({
  source: "meeks",
  code: CODE,
  name: "Meeks Pic-N-Pull",
  operator: "Meeks Recycling and Salvage LLC",
  address: "1205 Virginia Ave",
  city: "Martinsville",
  state: "VA",
  stateName: "Virginia",
  postalCode: "24112",
  lat: 36.6977581,
  lng: -79.90064989999999,
  websiteUrl: `${ORIGIN}/`,
  phone: "276-638-0710",
  email: null,
  initialMinimumCount: 471,
});

type MeeksRawRecord = {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string;
  readonly stock: string;
  readonly vin: string;
  readonly row: string;
  readonly arrival: string;
  readonly imageUrl: string | null;
  readonly location: string | null;
};

interface MeeksResolvedRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color: string | null;
  readonly stockNumber: string | null;
  readonly imageUrl: string | null;
  readonly availableDate: string | null;
  readonly section: string | null;
  readonly row: string | null;
}

type MeeksState = {
  readonly primary: readonly MeeksRawRecord[];
};

function cleanText(raw: string, optional = false): string {
  return decodeStrictHtmlText(raw, { optional, maxLength: 300, collapseWhitespace: false });
}

function parseMeeksImageUrl(raw: string | null): string | null {
  const url = raw === null ? null : URL.parse(raw, ORIGIN);

  return url !== null &&
    url.origin === ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/vehicle_photos\/[a-z0-9_-]+\.(?:jpe?g|png|webp)$/iu.test(url.pathname)
    ? url.href
    : null;
}

function extractCells(section: string, cellTag: "th" | "td", columns: number): string[][] {
  const matches = [...section.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)];

  if (
    matches.length !== [...section.matchAll(/<\/?tr\b/giu)].length / 2 ||
    section.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, "").trim().length > 0
  ) {
    throw new Error("Meeks table has incomplete or out-of-row cells.");
  }

  return matches.map((match) => {
    const row = match[1] ?? "";
    const pattern = new RegExp(`<${cellTag}\\b[^>]*>([\\s\\S]*?)<\\/${cellTag}\\s*>`, "giu");
    const cells = [...row.matchAll(pattern)];

    if (
      cells.length !== columns ||
      [...row.matchAll(/<\/?(?:td|th)\b/giu)].length !== columns * 2 ||
      row.replace(pattern, "").trim().length > 0
    ) {
      throw new Error(`Meeks table row lacks ${columns} complete cells.`);
    }

    return cells.map((c) => c[1] ?? "");
  });
}

function parseView(raw: string, view: "full" | "yard"): readonly MeeksRawRecord[] {
  const canonical = view === "full" ? FULL_INVENTORY_URL : INVENTORY_URL;
  const html = assertCompleteHtml(raw, `Meeks ${view}`);
  assertSingleCanonicalLink(html, canonical, `Meeks ${view}`);

  const plain = html.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

  if (
    !plain.includes(view === "full" ? "PIC and PULL Full Inventory" : "PIC and PULL Inventory") ||
    !plain.includes("Meeks Recycling and Salvage LLC") ||
    !plain.includes("Martinsville, VA") ||
    !plain.includes("276-656-1018")
  ) {
    throw new Error(`Meeks ${view} inventory owner or scope changed.`);
  }

  assertSingleVehiclesDataTable(
    raw,
    { kind: "pattern", pattern: MEEKS_DATATABLE_RE },
    `Meeks ${view}`,
    (s) => /["']#vehicles["']/u.test(s),
  );

  for (const match of html.matchAll(/(<(?:a|button)\b[^>]*>)([\s\S]*?)<\/(?:a|button)>/giu)) {
    const tag = match[1] ?? "";
    const href = readTagAttribute(tag, "href") ?? "";
    const url = URL.parse(cleanText(href, true), INVENTORY_URL);

    if (
      /\b(?:next|prev)\b/iu.test(readTagAttribute(tag, "rel") ?? "") ||
      /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/iu.test(
        cleanText(match[2] ?? "", true),
      ) ||
      (url?.origin === ORIGIN &&
        (/\/page\//iu.test(url.pathname) || /(?:page|paged|offset|cursor)=/iu.test(url.search)))
    ) {
      throw new Error("Meeks publishes an unread inventory continuation.");
    }
  }

  const tables = [...html.matchAll(/(<table\b[^>]*>)([\s\S]*?)<\/table\s*>/giu)];
  const table = tables[0];

  if (
    tables.length !== 1 ||
    [...html.matchAll(/<\/?table\b/giu)].length !== 2 ||
    readTagAttribute(table?.[1] ?? "", "id") !== "vehicles" ||
    /\bdata-(?:url|ajax|server|source)/iu.test(table?.[1] ?? "")
  ) {
    throw new Error("Meeks expected one complete local #vehicles table.");
  }

  const sections = extractTableSections(table?.[2] ?? "");
  const columns = view === "full" ? 12 : 11;

  const headers = extractCells(sections.head, "th", columns).map((cells) =>
    cells.map((c) => cleanText(c)),
  );

  const expected = [
    "Year",
    "Make",
    "Model",
    "Color",
    "Stock #",
    "VIN #",
    ...(view === "full" ? ["Location", "Yard Row"] : ["Vehicle Row"]),
    "Arrival Date",
    "Front",
    "Rear",
    "Inside",
  ];

  if (JSON.stringify(headers) !== JSON.stringify([expected])) {
    throw new Error("Meeks inventory headers changed.");
  }

  const native = extractCells(sections.body, "td", columns);

  if (native.length === 0 || native.length > 10_000) {
    throw new Error("Meeks inventory is empty or exceeds row limit.");
  }

  const offset = view === "full" ? 1 : 0;

  return native.map((cells) => {
    const front = cells[8 + offset] ?? "";
    let imageUrl: string | null = null;

    try {
      const links = [...front.matchAll(/<a\b[^>]*>/giu)];
      imageUrl =
        links.length === 1
          ? parseMeeksImageUrl(readTagAttribute(links[0]?.[0] ?? "", "href"))
          : null;
    } catch {
      imageUrl = null;
    }

    return {
      year: cleanText(cells[0] ?? ""),
      make: cleanText(cells[1] ?? ""),
      model: cleanText(cells[2] ?? ""),
      color: cleanText(cells[3] ?? "", true),
      stock: cleanText(cells[4] ?? "", true),
      vin: cleanText(cells[5] ?? ""),
      row: cleanText(cells[6 + offset] ?? "", true),
      arrival: cleanText(cells[7 + offset] ?? "", true),
      imageUrl,
      location: view === "full" ? cleanText(cells[6] ?? "", true) : null,
    };
  });
}

function toCandidate(record: MeeksRawRecord): MeeksResolvedRow | null {
  const vin = Engine.inventoryVin(record.vin, record.year);
  const year = /^\d{4}$/u.test(record.year.trim()) ? Number(record.year) : Number.NaN;
  const nativeMake = optionalCleanText(record.make, { requireAlnum: true });
  const make = Engine.normalizeCanonicalMake(nativeMake ?? "");
  const model = optionalCleanText(record.model, { requireAlnum: true });

  if (
    vin === null ||
    !Number.isInteger(year) ||
    year < 1886 ||
    year > 2100 ||
    nativeMake === null ||
    model === null ||
    !/[a-z]/iu.test(make)
  ) {
    return null;
  }

  return {
    vin,
    year,
    make,
    model,
    color: Engine.normalizeCanonicalColor(optionalCleanText(record.color, { requireAlnum: true })),
    stockNumber: optionalCleanText(record.stock, { requireAlnum: true }),
    imageUrl: parseMeeksImageUrl(record.imageUrl),
    availableDate: parseUsSlashDate(record.arrival, {
      requireTwoDigitYear: true,
      format: "iso-midnight",
    }),
    section: optionalCleanText(record.location, { requireAlnum: true }),
    row: optionalCleanText(record.row, { requireAlnum: true }),
  };
}

function reconcileViews(
  primary: readonly MeeksRawRecord[],
  consistency: readonly MeeksRawRecord[],
) {
  const groups = new Map<string, { primary: MeeksRawRecord[]; controls: MeeksRawRecord[] }>();

  for (const r of primary) {
    const key = r.vin.trim().toUpperCase();
    const g = groups.get(key) ?? { primary: [], controls: [] };
    g.primary.push(r);
    groups.set(key, g);
  }

  for (const r of consistency) {
    const key = r.vin.trim().toUpperCase();
    const g = groups.get(key);

    if (g === undefined || key.length === 0) {
      throw new Error("Meeks consistency donor is absent from the primary full inventory.");
    }

    g.controls.push(r);
  }

  const identityOf = (r: MeeksRawRecord) =>
    JSON.stringify([r.year.trim(), r.make.trim().toUpperCase(), r.model.trim().toUpperCase()]);

  const optionalFields = [
    "color",
    "stockNumber",
    "imageUrl",
    "availableDate",
    "section",
    "row",
  ] as const;

  const cars: Engine.RawRowObservation<MeeksResolvedRow>[] = [];
  const rejected: Engine.RejectedRowObservation[] = [];

  for (const group of groups.values()) {
    const conflict = new Set([...group.primary, ...group.controls].map(identityOf)).size > 1;

    let vehicle: {
      vin: string;
      year: number;
      make: string;
      model: string;
      color: string | null;
      stockNumber: string | null;
      imageUrl: string | null;
      availableDate: string | null;
      section: string | null;
      row: string | null;
    } | null = null;

    const metadata = new Map<(typeof optionalFields)[number], Set<string>>();

    for (const [records, isPrimary] of [
      [group.primary, true],
      [group.controls, false],
    ] as const) {
      for (const record of records) {
        const candidate = toCandidate(record);

        if (conflict || candidate === null) {
          if (isPrimary) {
            rejected.push({
              yardCode: CODE,
              vin: Engine.inventoryVin(record.vin, record.year),
              reason: conflict ? "Conflicting Meeks donor claim." : "Incomplete Meeks donor row.",
              context: {
                stockNumber: optionalCleanText(record.stock, { requireAlnum: true }),
                partialVin: record.vin || null,
              },
            });
          }

          continue;
        }

        if (isPrimary && vehicle === null) vehicle = { ...candidate };

        for (const field of optionalFields) {
          const val = candidate[field];
          const set = metadata.get(field) ?? new Set<string>();

          if (val !== null) set.add(val);
          metadata.set(field, set);
        }
      }
    }

    if (vehicle !== null) {
      for (const field of optionalFields) {
        const set = metadata.get(field) ?? new Set<string>();
        vehicle[field] = set.size === 1 ? ([...set][0] ?? null) : null;
      }

      cars.push({ yardCode: CODE, identityKey: vehicle.vin, row: vehicle });
    }
  }

  return { cars, rejected };
}

export const MEEKS_SOURCE: Engine.SourceDefinition<MeeksResolvedRow, MeeksState | null> = {
  source: "meeks",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 1_600, reason: "Meeks 1.6s polite request spacing." },
      maxBodyBytes: {
        value: 10 * 1024 * 1024,
        reason: "Meeks full inventory HTML can grow above 4 MiB.",
      },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Meeks.",
      ),
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "meeks:owner",
        kind: "owner-guard",
        url: `${ORIGIN}/`,
        yardCode: CODE,
      }),
    ],
    initialState: null,
  }),
  read(page, body, ctx) {
    if (page.kind === "owner-guard") {
      const html = assertCompleteHtml(body.body, "Meeks owner");
      assertSingleCanonicalLink(html, `${ORIGIN}/`, "Meeks owner");

      const plain = html
        .replace(/<[^>]*>/gu, " ")
        .replace(/&amp;/gu, "&")
        .replace(/\s+/gu, " ");

      const urls = [...html.matchAll(/<a\b[^>]*>/giu)].map(([tag]) =>
        readTagAttribute(tag, "href"),
      );

      if (
        !/Meeks Pic-N-Pull\s+1205 Virginia Ave Martinsville, VA/u.test(plain) ||
        !plain.includes("(276) 638-0710") ||
        !plain.includes("Use your own tools") ||
        !plain.includes(
          "Independent, Locally-owned, And Operated PIC and PULL Parts yard and SALVAGE YARD",
        ) ||
        !plain.includes("Meeks Recycling and Salvage LLC") ||
        !urls.includes(INVENTORY_URL) ||
        !urls.includes(FULL_INVENTORY_URL)
      ) {
        return guardFailure(CODE, "Meeks donor-yard identity or inventory links changed.");
      }

      return {
        next: [
          htmlPageRequest({
            key: "meeks:full",
            kind: "directory",
            url: FULL_INVENTORY_URL,
            yardCode: CODE,
          }),
        ],
      };
    }

    if (page.kind === "directory") {
      const primary = parseView(body.body, "full");

      return {
        state: { primary },
        next: [
          htmlPageRequest({
            key: "meeks:yard",
            kind: "listing",
            url: INVENTORY_URL,
            yardCode: CODE,
          }),
        ],
      };
    }

    const consistency = parseView(body.body, "yard");
    const primary = ctx.state?.primary;

    if (primary === undefined || primary.length === 0) {
      throw new Error("Meeks missing primary full inventory state before consistency check.");
    }

    return { ...reconcileViews(primary, consistency), state: null };
  },
  toVehicle(r, yard) {
    return acceptYardVehicle(
      yard,
      { lat: 36.6977581, lng: -79.90064989999999 },
      {
        source: "meeks",
        vin: r.vin,
        year: r.year,
        make: r.make,
        model: r.model,
        color: r.color,
        stockNumber: r.stockNumber,
        imageUrl: r.imageUrl,
        availableDate: r.availableDate,
        section: r.section,
        row: r.row,
        detailsUrl: FULL_INVENTORY_URL,
      },
    );
  },
};
