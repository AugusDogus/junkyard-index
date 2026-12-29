import {
  PageBody,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type PageRequest,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";

const ORIGIN = "https://utpap.com";
const MAX_ASSETS = 10_000;
const MAX_BLANK_MAKE_RATIO = 0.1;

type UtpapYardCode = "1064" | "1065";

const COLORS = new Set([
  "White",
  "Black",
  "Silver",
  "Red",
  "Gray",
  "Blue",
  "Tan",
  "Green",
  "Gold",
  "Maroon",
  "Brown",
  "Bronze",
  "Charcoal",
  "Orange",
  "Burgundy",
  "Yellow",
  "Purple",
  "Champagne",
  "Teal",
]);

const YARD_SPECS: Readonly<
  Record<
    UtpapYardCode,
    {
      readonly slug: "ogden" | "orem";
      readonly premiumName: "Ogden" | "Orem";
      readonly stockPrefix: "A" | "K";
      readonly yard: YardDefinition;
    }
  >
> = {
  "1064": {
    slug: "ogden",
    premiumName: "Ogden",
    stockPrefix: "A",
    yard: {
      code: "1064",
      name: "Utah Pic-A-Part Ogden",
      operator: "Utah Pic-A-Part",
      address: "555 W. 17th Street",
      city: "Ogden",
      state: "UT",
      stateName: "Utah",
      postalCode: "84404",
      phone: "801-612-6446",
      email: null,
      websiteUrl: `${ORIGIN}/ogden-inventory/`,
      lat: 41.2364008,
      lng: -111.9913269,
      service: YardService.resolve("utpap", "1064"),
      initialMinimumCount: 300,
    },
  },
  "1065": {
    slug: "orem",
    premiumName: "Orem",
    stockPrefix: "K",
    yard: {
      code: "1065",
      name: "Utah Pic-A-Part Orem",
      operator: "Utah Pic-A-Part",
      address: "255 S. Geneva Road",
      city: "Orem",
      state: "UT",
      stateName: "Utah",
      postalCode: "84058",
      phone: "801-756-5878",
      email: null,
      websiteUrl: `${ORIGIN}/orem-inventory/`,
      lat: 40.2926496,
      lng: -111.7331302,
      service: YardService.resolve("utpap", "1065"),
      initialMinimumCount: 225,
    },
  },
};

const YARDS: readonly YardDefinition[] = [YARD_SPECS["1064"].yard, YARD_SPECS["1065"].yard];

// Compact XML tuple: [stock, year, make, model, row, date, color, vin]
type CompactXmlRow = readonly [string, string, string, string, string, string, string, string];

export interface UtpapJoinedRow {
  readonly code: UtpapYardCode;
  readonly stock: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly row: string;
  readonly yardDate: string;
  readonly color: string;
  readonly vin: string;
  readonly photoUrl: string | null;
}

type UtpapYardState = {
  readonly byMake: Readonly<Record<string, readonly CompactXmlRow[]>>;
  readonly hasBlankMake: boolean;
};

type UtpapState = {
  readonly yards: Readonly<Partial<Record<UtpapYardCode, UtpapYardState>>>;
};

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

function decodeEntities(raw: string): string {
  return raw
    .replace(/&([^;]+);/gu, (entity, key: string) => {
      if (!key.startsWith("#")) {
        const value = NAMED_ENTITIES.get(key);

        if (value === undefined) throw new Error(`Unknown Utah inventory entity ${entity}.`);

        return value;
      }

      const point = /^#x[\da-f]+$/iu.test(key)
        ? Number.parseInt(key.slice(2), 16)
        : /^#\d+$/u.test(key)
          ? Number(key.slice(1))
          : NaN;

      if (
        !Number.isInteger(point) ||
        point <= 0 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
      ) {
        throw new Error("Invalid Utah inventory character reference.");
      }

      return String.fromCodePoint(point);
    })
    .trim();
}

function decodeXml(raw: string): string {
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);)/iu.test(raw)) {
    throw new Error("Unescaped Utah inventory ampersand.");
  }

  return decodeEntities(raw);
}

function stripRawText(raw: string): string {
  const clean = raw.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed Utah inventory comment or raw-text element.");
  }

  return clean;
}

function rawAttr(tag: string, name: string): string | null {
  const matches = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu),
  ].filter((m) => m[1]?.toLowerCase() === name);

  if (matches.length > 1) throw new Error(`Duplicate Utah HTML attribute ${name}.`);
  const m = matches[0];

  return m === undefined ? null : (m[2] ?? m[3] ?? m[4] ?? "");
}

const plain = (raw: string): string =>
  decodeEntities(raw.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ");

function makePath(code: UtpapYardCode, make?: string): string {
  const slug = YARD_SPECS[code].slug;

  return `/search-inventory_${slug}.php${make === undefined ? "" : `?${new URLSearchParams({ make, model: "" })}`}`;
}

export function utpapPhotoUrl(
  raw: string | null,
  code: UtpapYardCode,
  stock: string,
): string | null {
  let source: string | null;

  try {
    source = raw !== null && raw.length > 0 ? decodeEntities(raw) : null;
  } catch {
    return null;
  }

  const url = source !== null ? URL.parse(source, ORIGIN) : null;
  const prefix = YARD_SPECS[code].premiumName;

  return url !== null &&
    url.origin === ORIGIN &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0 &&
    url.pathname === `/${prefix}-inventory-photos/${stock}.jpeg`
    ? url.href
    : null;
}

function verifyYardOwner(html: string, code: UtpapYardCode): string | null {
  if (html.length > 1_000_000 || !/<\/html>\s*$/iu.test(html)) {
    return `Utah Pic-A-Part yard ${code} contact page is oversized or truncated.`;
  }

  const text = stripRawText(html)
    .replace(/<[^>]*>/gu, " ")
    .replace(/\s+/gu, " ");

  const spec = YARD_SPECS[code];
  const expected = spec.yard;
  const phoneDigits = (expected.phone ?? "").replace(/\D/gu, "");

  if (
    expected.address === null ||
    expected.postalCode === null ||
    !text.includes(expected.address) ||
    !text.includes(`${expected.city}, UT ${expected.postalCode}`) ||
    !text.replace(/\D/gu, "").includes(phoneDigits) ||
    !html.includes(`${ORIGIN}/${spec.slug}-inventory/`) ||
    !html.includes(ORIGIN + makePath(code))
  ) {
    return `Utah Pic-A-Part yard ${code} changed contact identity or PHP inventory link.`;
  }

  return null;
}

const REQUIRED_XML_FIELDS = [
  "S3CLIENTID",
  "YARD_NAME",
  "YARD_CITY",
  "YARD_STATE",
  "STOCKNUMBER",
  "iSTATUS",
  "LOCATION",
  "iYEAR",
  "MAKE",
  "MODEL",
  "VIN",
  "REFERENCE",
] as const;

function parseXml(raw: string, code: UtpapYardCode): readonly CompactXmlRow[] {
  if (/<!|<\?(?!xml\b)/iu.test(raw)) {
    throw new Error("Utah inventory XML has unsupported declarations.");
  }

  const root =
    /^\s*<\?xml version="1\.0" standalone="yes"\?>\s*<INVENTORY>([\s\S]*)<\/INVENTORY>\s*$/u.exec(
      raw,
    )?.[1];

  if (root === undefined) {
    throw new Error("Utah inventory XML root is missing or truncated.");
  }

  const blocks = [...root.matchAll(/<ASSET>([\s\S]*?)<\/ASSET>/gu)];

  if (
    blocks.length === 0 ||
    blocks.length > MAX_ASSETS ||
    root.replace(/<ASSET>[\s\S]*?<\/ASSET>/gu, "").trim().length > 0
  ) {
    throw new Error("Utah inventory XML contains empty, partial, or unexpected assets.");
  }

  const expectedCity = YARD_SPECS[code].yard.city.toUpperCase();
  const expectedName = `UTAH PIC-A-PART ${expectedCity}`;
  const seenStocks = new Set<string>();
  const seenVins = new Set<string>();
  const out: CompactXmlRow[] = [];

  for (const block of blocks) {
    const body = block[1] ?? "";
    const childRe = /<([A-Za-z][A-Za-z0-9_]*)\s*\/>|<([A-Za-z][A-Za-z0-9_]*)>([^<]*)<\/\2>/gu;
    const children = [...body.matchAll(childRe)];

    if (body.replace(childRe, "").trim().length > 0) {
      throw new Error("Utah inventory asset has partial or nested fields.");
    }

    const fields = new Map<string, string>();

    for (const child of children) {
      const key = child[1] ?? child[2] ?? "";
      const val = decodeXml(child[3] ?? "");

      if (fields.has(key)) throw new Error(`Utah inventory asset repeats field ${key}.`);

      if (val.length > 500) throw new Error(`Utah inventory field ${key} exceeds 500 chars.`);

      fields.set(key, val);
    }

    for (const req of REQUIRED_XML_FIELDS) {
      if (!fields.has(req)) throw new Error(`Utah inventory asset missing required field ${req}.`);
    }

    const clientId = fields.get("S3CLIENTID") ?? "";
    const yardName = fields.get("YARD_NAME") ?? "";
    const yardCity = fields.get("YARD_CITY") ?? "";
    const yardState = fields.get("YARD_STATE") ?? "";
    const status = fields.get("iSTATUS") ?? "";
    const loc = fields.get("LOCATION") ?? "";
    const stock = fields.get("STOCKNUMBER") ?? "";
    const year = fields.get("iYEAR") ?? "";
    const make = fields.get("MAKE") ?? "";
    const model = fields.get("MODEL") ?? "";
    const row = fields.get("VEHICLE_ROW") ?? "";
    const date = fields.get("YARD_DATE") ?? "";
    const color = fields.get("COLOR") ?? "";
    const vin = fields.get("VIN") ?? "";

    if (
      clientId !== code ||
      yardState !== "UT" ||
      status !== "0" ||
      loc !== "YARD" ||
      yardCity !== expectedCity ||
      yardName !== expectedName
    ) {
      throw new Error("Utah inventory asset has contradictory yard ownership.");
    }

    if (seenStocks.has(stock)) throw new Error("Utah inventory feed repeats a stock identity.");
    seenStocks.add(stock);

    if (make.trim().length > 0) {
      const canonical = inventoryVin(vin, year);

      if (canonical !== null) {
        if (seenVins.has(canonical)) {
          throw new Error("Utah inventory feed reuses a valid VIN across different stocks.");
        }

        seenVins.add(canonical);
      }
    }

    out.push([stock, year, make, model, row, date, color, vin]);
  }

  return out;
}

function parseMakes(raw: string): readonly string[] {
  if (!/<\/html>\s*$/iu.test(raw)) {
    throw new Error("Utah native make directory is truncated.");
  }

  const clean = stripRawText(raw);
  const select = /<select\b[^>]*id="makeSelect"[^>]*>([\s\S]*?)<\/select>/iu.exec(clean)?.[1];

  if (select === undefined) {
    throw new Error("Utah native make directory is missing.");
  }

  const options = [...select.matchAll(/<option\b[^>]*>/giu)].map(([tag]) => {
    const val = rawAttr(tag, "value");

    if (val === null) throw new Error("Utah native make option has no value.");

    return decodeEntities(val);
  });

  if (options.length === 0 || options.length > 200 || new Set(options).size !== options.length) {
    throw new Error("Utah native make directory is empty, repeated, or oversized.");
  }

  return options;
}

const PHP_HEADERS = [
  "Year",
  "Make",
  "Model",
  "Stock#",
  "Engine",
  "Vehicle Row",
  "Date Set",
  "Image",
] as const;

interface PhpPhotoRow {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly stock: string;
  readonly row: string;
  readonly date: string;
  readonly photo: string | null;
}

function parseMakePage(raw: string, code: UtpapYardCode, make: string): readonly PhpPhotoRow[] {
  if (!/<\/html>\s*$/iu.test(raw)) {
    throw new Error("Utah native inventory page is truncated.");
  }

  const clean = stripRawText(raw);
  const tables = [...clean.matchAll(/<table\b[^>]*id="cars-table"[^>]*>([\s\S]*?)<\/table>/giu)];
  const table = tables[0]?.[1];

  if (tables.length !== 1 || table === undefined || /<table\b/iu.test(table)) {
    throw new Error("Utah native inventory table is missing or ambiguous.");
  }

  const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];

  if (table.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/giu, "").trim().length > 0) {
    throw new Error("Utah native inventory table has partial rows.");
  }

  const headers = [...(rows[0]?.[1] ?? "").matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/giu)].map((m) =>
    plain(m[1] ?? ""),
  );

  if (headers.length !== PHP_HEADERS.length || headers.some((h, i) => h !== PHP_HEADERS[i])) {
    throw new Error("Utah native inventory headings changed.");
  }

  const out: PhpPhotoRow[] = [];
  const seenStocks = new Set<string>();

  for (const rowMatch of rows.slice(1)) {
    const body = rowMatch[1] ?? "";
    const cells = [...body.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/giu)].map((m) => m[1] ?? "");

    if (cells.length !== 8 || body.replace(/<td\b[^>]*>[\s\S]*?<\/td>/giu, "").trim().length > 0) {
      throw new Error("Utah native inventory cell contract changed.");
    }

    const [year = "", nativeMake = "", model = "", stock = "", , position = "", date = ""] =
      cells.map(plain);

    if (nativeMake !== make) {
      throw new Error(`Utah native make search for ${make} returned ${nativeMake}.`);
    }

    if (seenStocks.has(stock)) throw new Error(`Utah native make search repeats stock ${stock}.`);
    seenStocks.add(stock);

    const imgCell = cells[7] ?? "";
    const images = [...imgCell.matchAll(/<img\b[^>]*>/giu)];
    const links = [...imgCell.matchAll(/<a\b[^>]*>/giu)];

    const rawSource =
      images.length === 1
        ? rawAttr(images[0]?.[0] ?? "", "src")
        : images.length === 0 && links.length === 1
          ? rawAttr(links[0]?.[0] ?? "", "href")
          : null;

    out.push({
      year,
      make: nativeMake,
      model,
      stock,
      row: position,
      date,
      photo: utpapPhotoUrl(rawSource, code, stock),
    });
  }

  return out;
}

function sourceDate(raw: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{3})?$/u.exec(raw);

  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const date = new Date(Date.UTC(year, month - 1, day));

  return year >= 1886 &&
    year <= 2100 &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString()
    : null;
}

const pageReq = (
  key: string,
  kind: PageRequest["kind"],
  path: string,
  yardCode: UtpapYardCode,
  expectedMime: "text/html" | "application/xml" = "text/html",
): PageRequest => ({
  key,
  kind,
  url: ORIGIN + path,
  method: "GET",
  expectedMime,
  allowedContentTypes:
    expectedMime === "application/xml" ? ["text/xml", "application/xml"] : undefined,
  retryableStatuses: kind === "listing" ? [500] : undefined,
  deferrableStatuses: [500, 502, 503, 504],
  followRedirects: false,
  yardCode,
});

const isYardCode = (raw: string | undefined): raw is UtpapYardCode =>
  raw === "1064" || raw === "1065";

export const UTPAP_SOURCE: SourceDefinition<UtpapJoinedRow, UtpapState> = {
  source: "utpap",
  yards: { kind: "static", yards: YARDS },
  site: {
    baseUrl: ORIGIN,
    platform: "utpap",
    transport: "http",
    userAgentProfile: "browser",
    limits: {
      spacingMs: documentedOverride(
        1_600,
        "Legacy Utah Pic-A-Part crawler paced requests at 1.6 s intervals.",
      ),
      requestTimeoutMs: documentedOverride(
        20_000,
        "Legacy Utah Pic-A-Part HTTP requests used a 20 s timeout.",
      ),
      maxBodyBytes: documentedOverride(
        5_000_000,
        "Utah Pic-A-Part inventory XML feeds are bounded to 5 MiB.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy Utah Pic-A-Part 10% maximum rejection/unsettled ratio.",
      ),
    },
  },

  start: () => ({
    pages: [
      pageReq("owner::1064", "owner-guard", "/ogden-inventory/", "1064"),
      pageReq("owner::1065", "owner-guard", "/orem-inventory/", "1065"),
    ],
    initialState: { yards: {} },
  }),

  read(page, body, { state }): ReadOutcome<UtpapJoinedRow, UtpapState> {
    if (!isYardCode(page.yardCode)) {
      throw new Error(`Utah Pic-A-Part page "${page.key}" missing valid yardCode.`);
    }

    const code = page.yardCode;
    const spec = YARD_SPECS[code];
    const text = PageBody.readText(body);

    if (page.key === `owner::${code}`) {
      const err = verifyYardOwner(text, code);

      if (err !== null) {
        return {
          yardGuardFailure: { yardCode: code, reason: "owner-or-config-changed", detail: err },
        };
      }

      return {
        next: [
          pageReq(`premium::${code}`, "config-guard", `/${spec.slug}-premium-inventory/`, code),
        ],
        nextPlacement: "front",
      };
    }

    if (page.key === `premium::${code}`) {
      const premiumPath = `/invupdPremium${spec.premiumName}.html`;

      if (!text.includes(ORIGIN + premiumPath)) {
        return {
          yardGuardFailure: {
            yardCode: code,
            reason: "owner-or-config-changed",
            detail: `Utah yard ${code} premium page no longer links ${premiumPath}.`,
          },
        };
      }

      return {
        next: [pageReq(`script::${code}`, "config-guard", premiumPath, code)],
        nextPlacement: "front",
      };
    }

    if (page.key === `script::${code}`) {
      const xmlPath = `/${code}_inventory.xml`;

      if (!text.includes(`fetch('${code}_inventory.xml')`)) {
        return {
          yardGuardFailure: {
            yardCode: code,
            reason: "owner-or-config-changed",
            detail: `Utah yard ${code} script no longer fetches ${xmlPath}.`,
          },
        };
      }

      return {
        next: [pageReq(`xml::${code}`, "directory", xmlPath, code, "application/xml")],
        nextPlacement: "front",
      };
    }

    if (page.key === `xml::${code}`) {
      const parsed = parseXml(text, code);
      const blank = parsed.filter((r) => r[2].trim().length === 0);

      if (blank.length / parsed.length > MAX_BLANK_MAKE_RATIO) {
        throw new Error(
          `Utah yard ${code}: ${blank.length}/${parsed.length} XML donors have blank make (>10%).`,
        );
      }

      const byMake: Record<string, CompactXmlRow[]> = {};

      for (const rec of parsed) {
        if (rec[2].trim().length === 0) continue;
        const list = byMake[rec[2]];

        if (list === undefined) byMake[rec[2]] = [rec];
        else list.push(rec);
      }

      const rejected: RejectedRowObservation[] = blank.map((rec) => {
        const vin = inventoryVin(rec[7], rec[1]);

        return {
          yardCode: code,
          vin,
          reason: "Blank XML make excluded from native make search.",
          context: { stockNumber: rec[0], partialVin: rec[7] || null },
        };
      });

      return {
        rejected: rejected.length > 0 ? rejected : undefined,
        next: [pageReq(`dir::${code}`, "directory", makePath(code), code)],
        nextPlacement: "front",
        state: {
          yards: {
            ...state.yards,
            [code]: { byMake, hasBlankMake: blank.length > 0 },
          },
        },
      };
    }

    if (page.key === `dir::${code}`) {
      const yardState = state.yards[code];

      if (yardState === undefined) {
        throw new Error(`Utah yard ${code} XML state missing before directory check.`);
      }

      const rawOptions = parseMakes(text);

      const makes = (
        yardState.hasBlankMake ? rawOptions.filter((m) => m.length > 0) : [...rawOptions]
      ).sort();

      const xmlMakes = Object.keys(yardState.byMake).sort();

      if (makes.length !== xmlMakes.length || makes.some((m, i) => m !== xmlMakes[i])) {
        throw new Error(`Utah yard ${code} XML and native make directory disagree.`);
      }

      return {
        next: makes.map((make) =>
          pageReq(`make::${code}::${make}`, "listing", makePath(code, make), code),
        ),
        nextPlacement: "front",
      };
    }

    const prefix = `make::${code}::`;

    if (!page.key.startsWith(prefix)) {
      throw new Error(`Unexpected Utah page key "${page.key}".`);
    }

    const make = page.key.slice(prefix.length);
    const yardState = state.yards[code];
    const xmlRows = yardState?.byMake[make];

    if (yardState === undefined || xmlRows === undefined) {
      throw new Error(`Missing XML records for Utah yard ${code} make "${make}".`);
    }

    const phpRows = parseMakePage(text, code, make);
    const phpByStock = new Map(phpRows.map((r) => [r.stock, r] as const));

    if (phpByStock.size !== phpRows.length || phpRows.length !== xmlRows.length) {
      throw new Error(
        `Utah yard ${code} make "${make}" XML (${xmlRows.length}) and PHP (${phpRows.length}) stock counts disagree.`,
      );
    }

    const cars: RawRowObservation<UtpapJoinedRow>[] = [];

    for (const [stock, year, xmlMake, model, xmlRow, xmlDate, color, vin] of xmlRows) {
      const php = phpByStock.get(stock);

      if (php === undefined || php.year !== year || php.make !== xmlMake || php.model !== model) {
        throw new Error(`Utah XML and PHP disagree on donor ${stock}.`);
      }

      const position =
        php.row.length > 0 && xmlRow.length > 0 && php.row !== xmlRow ? "" : xmlRow || php.row;

      const dateParts = xmlDate.slice(0, 10).split("-");
      const expectedPhpDate = `${dateParts[1] ?? ""}.${dateParts[2] ?? ""}.${(dateParts[0] ?? "").slice(2)}`;

      const yardDate =
        php.date.length > 0 && xmlDate.length > 0 && php.date !== expectedPhpDate ? "" : xmlDate;

      const photoUrl = utpapPhotoUrl(php.photo, code, stock);

      cars.push({
        yardCode: code,
        identityKey: stock,
        row: {
          code,
          stock,
          year,
          make: xmlMake,
          model,
          row: position,
          yardDate,
          color,
          vin,
          photoUrl,
        },
        photoMirror: photoUrl !== null ? { sourceUrl: photoUrl } : undefined,
      });
    }

    const { [make]: _done, ...remainingByMake } = yardState.byMake;
    const nextYards: Partial<Record<UtpapYardCode, UtpapYardState>> = { ...state.yards };

    if (Object.keys(remainingByMake).length === 0) {
      delete nextYards[code];
    } else {
      nextYards[code] = { ...yardState, byMake: remainingByMake };
    }

    return {
      cars,
      state: { yards: nextYards },
    };
  },

  toVehicle(row, yard) {
    const vin = inventoryVin(row.vin, row.year);
    const year = /^\d{4}$/u.test(row.year) ? Number(row.year) : NaN;
    const make = normalizeCanonicalMake(row.make);
    const model = row.model.trim();
    const colorRaw = normalizeCanonicalColor(row.color);
    const color = colorRaw !== null && COLORS.has(colorRaw) ? colorRaw : null;
    const expectedPrefix = YARD_SPECS[row.code].stockPrefix;
    const validStock = new RegExp(`^${expectedPrefix}\\d{6}$`, "u").test(row.stock);

    const ctx = {
      stockNumber: row.stock || null,
      partialVin: row.vin || null,
      year: Number.isInteger(year) ? year : null,
      make: make || null,
      model: model || null,
    };

    if (
      vin === null ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      make.length === 0 ||
      /^(?:unknown|other|n\/?a|ATV \/ MOTORCYCLE)$/iu.test(row.make) ||
      model.length === 0 ||
      /^(?:unknown|other|n\/?a)$/iu.test(model) ||
      !validStock ||
      yard.code !== row.code
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid VIN." : "Incomplete or non-automotive donor.",
        vin ?? undefined,
        ctx,
      );
    }

    return VehicleResult.accepted({
      source: "utpap",
      vin,
      year,
      make,
      model,
      color,
      stockNumber: row.stock,
      row: /^[1-9]\d*$/u.test(row.row) ? row.row : null,
      availableDate: sourceDate(row.yardDate),
      imageUrl: null,
      detailsUrl: ORIGIN + makePath(row.code, row.make),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 0,
      lng: yard.lng ?? 0,
      section: null,
      space: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
