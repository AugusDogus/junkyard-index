import {
  documentedOverride,
  normalizeCanonicalMake,
  Schema,
  VehicleResult,
  YardService,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";

const ORIGIN = "https://acepickapart.com";
const INVENTORY_URL = `${ORIGIN}/search-inventory/`;
const AJAX_URL = `${ORIGIN}/wp-content/themes/jupiter/ajax.php`;
const YARD_CODE = "jacksonville";

const MIN_MAKE_OPTIONS = 25;
const MAX_MAKES = 200;
const INITIAL_MINIMUM_COUNT = 724;
const IN_YARD_ROW_PATTERN = /^\d+[A-Z]?$/iu;

const EXPECTED_HEADERS = [
  "IMAGE",
  "YEAR",
  "MAKE",
  "MODEL",
  "EXTERIOR",
  "INTERIOR",
  "ENGINE",
  "TRANS",
  "STOCK #",
  "ROW",
  "DATE IN YARD",
] as const;

const YARD: YardDefinition = {
  code: YARD_CODE,
  name: "Ace Pick-A-Part",
  operator: "Ace Pick-A-Part",
  address: "9152 N. Main Street",
  city: "Jacksonville",
  state: "FL",
  stateName: "Florida",
  postalCode: "32218",
  lat: 30.406598,
  lng: -81.650088,
  websiteUrl: `${ORIGIN}/`,
  phone: "904-765-5507",
  email: null,
  service: YardService.resolve("acepickapart", YARD_CODE),
  initialMinimumCount: INITIAL_MINIMUM_COUNT,
};

export function acepickapartMakeUrl(make: string): string {
  const trimmed = make.trim();

  if (trimmed.length === 0) {
    throw new Error("Ace Pick-A-Part make query cannot be empty.");
  }

  return `${AJAX_URL}?inner_search=true&make=${encodeURIComponent(trimmed)}`;
}

// Only the native /ProductFolders/<stock>/<basename>.(jpg|png|webp) image shape
// is accepted; every other path, host, or extension collapses to null.
export function acepickapartImageUrl(raw: string): string | null {
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;

  const parsed = URL.parse(trimmed, INVENTORY_URL);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "acepickapart.com" && parsed.hostname !== "www.acepickapart.com") ||
    !/^\/ProductFolders\/[^/]+\/[^/]+\.(?:jpe?g|png|webp)$/iu.test(parsed.pathname)
  ) {
    return null;
  }

  parsed.hostname = "acepickapart.com";
  parsed.hash = "";
  parsed.search = "";

  return parsed.toString();
}

function safeCodePoint(code: number): string {
  if (!Number.isSafeInteger(code) || code < 0 || code > 0x10ffff) return "";

  return String.fromCodePoint(code);
}

function decodeEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#0*39;|&apos;/giu, "'")
    .replace(/&#(\d+);/gu, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)));
}

function cleanCell(raw: string): string | null {
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/gu, " ");
  const withoutTags = withoutComments.replace(/<[^>]*>/gu, " ");
  const collapsed = decodeEntities(withoutTags).replace(/\s+/gu, " ").trim();

  return collapsed.length > 0 ? collapsed : null;
}

function parseYear(raw: string | null): number | null {
  if (raw === null || !/^\d{4}$/u.test(raw)) return null;

  const year = Number.parseInt(raw, 10);

  return Number.isInteger(year) ? year : null;
}

function parseUsSlashDate(raw: string | null): string | null {
  if (raw === null) return null;

  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(raw);

  if (!match?.[1] || !match[2] || !match[3]) return null;

  const month = Number.parseInt(match[1], 10);
  const day = Number.parseInt(match[2], 10);
  const year = Number.parseInt(match[3], 10);

  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1990 || year > 2100) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function extractFirstImageUrl(cellHtml: string): string | null {
  const activeHtml = cellHtml.replace(/<!--[\s\S]*?-->/gu, "");
  const dataImage = /data-image=["']([^"']+)["']/iu.exec(activeHtml)?.[1];

  if (dataImage !== undefined) {
    const resolved = acepickapartImageUrl(decodeEntities(dataImage));

    if (resolved !== null) return resolved;
  }

  const srcImage = /\bsrc=["']([^"']+)["']/iu.exec(activeHtml)?.[1];

  return srcImage !== undefined ? acepickapartImageUrl(decodeEntities(srcImage)) : null;
}

interface AcepickapartRow {
  readonly stockNumber: string;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly imageUrl: string | null;
}

interface RowStatus {
  readonly inYard: boolean;
  readonly row: string | null;
}

function classifyRowStatus(rawRow: string | null, make: string, index: number): RowStatus {
  if (rawRow === null || /^NOT\s+IN$/iu.test(rawRow)) {
    return { inYard: false, row: null };
  }

  if (IN_YARD_ROW_PATTERN.test(rawRow)) {
    return { inYard: true, row: rawRow };
  }

  throw new Error(`Ace Pick-A-Part ${make} row ${index} has unrecognized Row value "${rawRow}".`);
}

export function parseAcepickapartMakes(html: string): readonly string[] {
  if (!/<\/html>/iu.test(html)) {
    throw new Error("Ace Pick-A-Part makes page is truncated (missing </html>).");
  }

  const selectMatch = /<select\b[^>]*\bid=["']search_make["'][^>]*>([\s\S]*?)<\/select>/iu.exec(
    html,
  );

  if (!selectMatch?.[1]) {
    throw new Error("Ace Pick-A-Part makes page is missing #search_make select.");
  }

  const seen = new Set<string>();
  const makes: string[] = [];

  for (const option of selectMatch[1].matchAll(/<option\b[^>]*\bvalue=["']([^"']*)["'][^>]*>/giu)) {
    const value = decodeEntities(option[1] ?? "")
      .replace(/\s+/gu, " ")
      .trim();

    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    makes.push(value);
  }

  if (makes.length < MIN_MAKE_OPTIONS) {
    throw new Error(
      `Ace Pick-A-Part makes dropdown has only ${makes.length} options; expected at least ${MIN_MAKE_OPTIONS}.`,
    );
  }

  if (makes.length > MAX_MAKES) {
    throw new Error(
      `Ace Pick-A-Part makes dropdown returned ${makes.length} options; exceeds ${MAX_MAKES} cap.`,
    );
  }

  return makes;
}

interface ParsedTableRow {
  readonly inYard: boolean;
  readonly row: AcepickapartRow | null;
}

function parseOneTableRow(cells: readonly string[], make: string, index: number): ParsedTableRow {
  const stockNumber = cleanCell(cells[8] ?? "");

  if (stockNumber === null) {
    throw new Error(`Ace Pick-A-Part ${make} row ${index} is missing Stock #.`);
  }

  const parsedMake = cleanCell(cells[2] ?? "");

  if (parsedMake === null || parsedMake.toUpperCase() !== make.trim().toUpperCase()) {
    throw new Error(
      `Ace Pick-A-Part ${make} row ${index} returned mismatched make "${parsedMake ?? ""}".`,
    );
  }

  const status = classifyRowStatus(cleanCell(cells[9] ?? ""), make, index);

  if (!status.inYard) {
    return { inYard: false, row: null };
  }

  return {
    inYard: true,
    row: {
      stockNumber,
      year: parseYear(cleanCell(cells[1] ?? "")),
      make: parsedMake,
      model: cleanCell(cells[3] ?? ""),
      color: cleanCell(cells[4] ?? ""),
      engine: cleanCell(cells[6] ?? ""),
      transmission: cleanCell(cells[7] ?? ""),
      row: status.row,
      availableDate: parseUsSlashDate(cleanCell(cells[10] ?? "")),
      imageUrl: extractFirstImageUrl(cells[0] ?? ""),
    },
  };
}

interface ParsedTable {
  readonly rows: readonly AcepickapartRow[];
  readonly excluded: number;
}

export function parseAcepickapartMakeTable(html: string, make: string): ParsedTable {
  const tableMatch = /<table\b[^>]*>([\s\S]*?)<\/table>/iu.exec(html);

  if (!tableMatch?.[1]) {
    throw new Error(`Ace Pick-A-Part ${make} response is missing complete <table>...</table>.`);
  }

  const rows = [...tableMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];
  const headerRow = rows[0]?.[1];

  if (headerRow === undefined) {
    throw new Error(`Ace Pick-A-Part ${make} table is missing header row.`);
  }

  const headers = [...headerRow.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/giu)].map((cell) =>
    (cleanCell(cell[1] ?? "") ?? "").toUpperCase(),
  );

  if (
    headers.length !== EXPECTED_HEADERS.length ||
    EXPECTED_HEADERS.some((name, index) => headers[index] !== name)
  ) {
    throw new Error(`Ace Pick-A-Part ${make} table header mismatch: got [${headers.join(", ")}].`);
  }

  const parsedRows: AcepickapartRow[] = [];
  let excluded = 0;
  let nonBlankRows = 0;

  for (let i = 1; i < rows.length; i++) {
    const rowHtml = rows[i]?.[1] ?? "";
    const trimmedRow = rowHtml.replace(/<!--[\s\S]*?-->/gu, "").trim();

    if (trimmedRow.length === 0) continue;

    nonBlankRows += 1;

    const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/giu)].map(
      (cell) => cell[1] ?? "",
    );

    if (cells.length !== EXPECTED_HEADERS.length) {
      throw new Error(
        `Ace Pick-A-Part ${make} row ${i} has ${cells.length} cells; expected ${EXPECTED_HEADERS.length}.`,
      );
    }

    const result = parseOneTableRow(cells, make, i);

    if (result.inYard && result.row !== null) {
      parsedRows.push(result.row);
    } else {
      excluded += 1;
    }
  }

  if (nonBlankRows === 0) {
    throw new Error(`Ace Pick-A-Part ${make} table returned 0 rows for a listed make.`);
  }

  return { rows: parsedRows, excluded };
}

const StateSchema = Schema.Struct({
  makes: Schema.Array(Schema.String),
});

type AcepickapartState = typeof StateSchema.Type | undefined;

const MAKES_PAGE_KEY = "ace:makes";

function makePageKey(make: string): string {
  return `ace:make:${make}`;
}

function makeTableRequest(make: string): PageRequest {
  return {
    key: makePageKey(make),
    kind: "listing",
    url: acepickapartMakeUrl(make),
    method: "POST",
    expectedMime: "text/html",
    deferrableStatuses: [403, 500, 502, 503, 504],
    retryableStatuses: [500, 502, 503, 504],
    yardCode: YARD_CODE,
    extraHeaders: {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
      "cache-control": "no-cache",
      referer: INVENTORY_URL,
    },
  };
}

function usableText(value: string | null): string | null {
  if (value === null) return null;

  const trimmed = value.trim();

  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/iu.test(trimmed) ||
    /^(?:unknown|other|n\/?a|null|none|undefined|not\s+available|[-?]+)$/iu.test(trimmed)
  ) {
    return null;
  }

  return trimmed;
}

function formatColor(raw: string | null): string | null {
  const value = usableText(raw);

  return value === null ? null : value.toLowerCase().replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
}

function formatEngine(raw: string | null): string | null {
  const value = usableText(raw);

  return value === null || /^CYL-?$/iu.test(value) ? null : value;
}

export const ACEPICKAPART_SOURCE: SourceDefinition<AcepickapartRow, AcepickapartState> = {
  source: "acepickapart",
  identityMode: "vin-or-yard-id",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "jupiter-wp-ajax",
    transport: "http",
    userAgentProfile: "bot-compatible",
    limits: {
      spacingMs: documentedOverride(
        350,
        "Ace Pick-A-Part legacy 350ms per-request gate across the makes GET and one POST per make.",
      ),
      maxBodyBytes: documentedOverride(
        4 * 1024 * 1024,
        "Legacy acepickapart-client cap: individual make tables stay under 4 MiB.",
      ),
    },
  },
  start: () => ({
    pages: [
      {
        key: MAKES_PAGE_KEY,
        kind: "directory",
        url: INVENTORY_URL,
        expectedMime: "text/html",
        deferrableStatuses: [403, 500, 502, 503, 504],
        retryableStatuses: [500, 502, 503, 504],
        extraHeaders: {
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          "cache-control": "no-cache",
        },
      },
    ],
    initialState: undefined,
  }),
  read(page, body) {
    if (page.key === MAKES_PAGE_KEY) {
      const makes = parseAcepickapartMakes(body.body);

      return {
        next: makes.map(makeTableRequest),
        state: { makes },
      };
    }

    const match = /^ace:make:(.+)$/u.exec(page.key);

    if (match?.[1] === undefined) {
      throw new Error(`Invalid Ace Pick-A-Part page key "${page.key}".`);
    }

    const make = match[1];
    const parsed = parseAcepickapartMakeTable(body.body, make);

    const cars: RawRowObservation<AcepickapartRow>[] = [];
    const rejected: RejectedRowObservation[] = [];
    const maxYear = new Date().getUTCFullYear() + 1;

    for (const row of parsed.rows) {
      const year = row.year;
      const rawMake = usableText(row.make);
      const canonicalMake = rawMake !== null ? normalizeCanonicalMake(rawMake) : "";
      const model = usableText(row.model);

      if (
        year === null ||
        !Number.isInteger(year) ||
        year < 1886 ||
        year > maxYear ||
        canonicalMake.length === 0 ||
        model === null
      ) {
        rejected.push({
          yardCode: YARD_CODE,
          vin: null,
          reason: "Invalid YMM.",
          context: {
            stockNumber: row.stockNumber,
            partialVin: null,
            year,
            make: rawMake,
            model,
          },
        });
        continue;
      }

      cars.push({
        yardCode: YARD_CODE,
        identityKey: row.stockNumber,
        row,
      });
    }

    return {
      cars,
      rejected: rejected.length > 0 ? rejected : undefined,
      empty:
        cars.length === 0 && parsed.rows.length === 0 ? { kind: "confirmed-empty" } : undefined,
    };
  },
  toVehicle(row, yard) {
    const year = row.year;
    const rawMake = usableText(row.make);
    const canonicalMake = rawMake !== null ? normalizeCanonicalMake(rawMake) : "";
    const model = usableText(row.model);
    const maxYear = new Date().getUTCFullYear() + 1;

    if (
      year === null ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > maxYear ||
      canonicalMake.length === 0 ||
      model === null
    ) {
      return VehicleResult.rejected("Invalid YMM.", undefined, {
        stockNumber: row.stockNumber,
        partialVin: null,
        year,
        make: rawMake,
        model,
      });
    }

    return VehicleResult.accepted({
      source: "acepickapart",
      // Ace Pick-A-Part exposes stock numbers only (never VINs). Leaving vin
      // empty forces vin-or-yard-id to mint ~nv1: keys even for pre-1981 cars
      // whose 6-char stock numbers would otherwise match pre-1981 VIN length.
      vin: "",
      year,
      make: canonicalMake,
      model,
      sourceMake: rawMake,
      sourceModel: model,
      color: formatColor(row.color),
      stockNumber: row.stockNumber,
      imageUrl: row.imageUrl,
      availableDate: row.availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: row.row,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: formatEngine(row.engine),
      trim: null,
      transmission: usableText(row.transmission),
    });
  },
};

export type AcepickapartRowType = AcepickapartRow;

export type AcepickapartStateType = AcepickapartState;

export const ACEPICKAPART_INVENTORY_URL = INVENTORY_URL;

export const ACEPICKAPART_YARD = YARD;

export const ACEPICKAPART_MINIMUM = INITIAL_MINIMUM_COUNT;
