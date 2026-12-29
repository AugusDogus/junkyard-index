import * as Engine from "../engine/public.ts";
import { assertCompleteHtmlDocument, htmlAttribute } from "../platforms/html-scrape.ts";

const ORIGIN = "http://picapartyard.com";
const ROOT_URL = `${ORIGIN}/`;
const INVENTORY_URL = `${ORIGIN}/vehicles-on-premises/`;
const CODE = "tarentum";

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Millerstown Pic-A-Part",
  operator: "Millerstown Pic-A-Part",
  address: "3148 Lardintown Road",
  city: "Tarentum",
  state: "PA",
  stateName: "Pennsylvania",
  postalCode: "15084",
  lat: 40.6712657,
  lng: -79.7982583,
  websiteUrl: ROOT_URL,
  phone: "724-224-4777",
  email: null,
  service: Engine.YardService.resolve("millerstown", CODE),
  initialMinimumCount: 362,
};

const COLUMNS = [
  [52.44, "stock"],
  [106.7, "vin"],
  [231.62, "type"],
  [271.37, "make"],
  [314.57, "model"],
  [360.53, "year"],
  [409.25, "color"],
  [461.35, "trim"],
  [504.55, "engine"],
  [551.83, "transmission"],
  [592.39, "style"],
] as const;

type Column = (typeof COLUMNS)[number][1];

export type MillerstownRow = Readonly<Record<Column, string>>;

const HEADER_ROW: MillerstownRow = {
  stock: "Inventory",
  vin: "VIN",
  type: "Type",
  make: "Make",
  model: "Model",
  year: "Year",
  color: "Color",
  trim: "Trim",
  engine: "Engine",
  transmission: "Trans",
  style: "Style",
};

const LAYOUT = {
  fontSize: 11.28,
  firstBaseline: 544.08,
  rowPitch: 18.84,
  rowsPerPage: 26,
  startTolerance: 0.15,
  baselineTolerance: 0.25,
  rightAlignedGap: 4.08,
  rightAlignedTolerance: 0.1,
} as const;

const WIN1252 = new TextDecoder("windows-1252", { fatal: true });

const plain = (html: string) =>
  html
    .replace(/<[^>]*>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const decodeAmp = (text: string) => text.replace(/&amp;|&#0*38;|&#x0*26;/giu, "&");

function elementById(clean: string, id: string): string {
  const openings = [...clean.matchAll(/<(?:div|h1)\b[^>]*>/giu)].filter(
    ([tag]) => htmlAttribute(tag, "id") === id,
  );

  const opening = openings[0];

  if (openings.length !== 1 || opening === undefined || opening.index === undefined) {
    throw new Error(`Millerstown page expected one #${id} element.`);
  }

  const rest = clean.slice(opening.index + opening[0].length);
  const closing = /<\/(?:div|h1)\s*>/iu.exec(rest);

  if (closing === null) throw new Error(`Millerstown page has unclosed #${id}.`);

  return plain(rest.slice(0, closing.index));
}

function verifyOwnerPage(raw: string, expectedCanonical: string): string {
  const clean = assertCompleteHtmlDocument(raw, "Millerstown");
  const name = elementById(clean, "site_title");
  const address = elementById(clean, "text-4");
  const contact = elementById(clean, "text-5");

  if (
    name !== "Millerstown Pic-A-Part Yard" ||
    address !== "Location: 3148 Lardintown Road Tarentum, PA 15084" ||
    contact !== "Contact Us: Tel: 724-224-4777 Fax: 724-224-4154"
  ) {
    throw new Error("Millerstown operator, address, or phone changed.");
  }

  const canonicals = [...clean.matchAll(/<link\b[^>]*>/giu)].filter(
    ([tag]) => htmlAttribute(tag, "rel") === "canonical",
  );

  if (
    canonicals.length !== 1 ||
    htmlAttribute(canonicals[0]?.[0] ?? "", "href") !== expectedCanonical
  ) {
    throw new Error("Millerstown canonical page URL is missing or changed.");
  }

  return clean;
}

function parsePdfUrl(href: string): string {
  const url = URL.parse(decodeAmp(href), INVENTORY_URL);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    !url.pathname.startsWith("/wp-content/uploads/") ||
    !url.pathname.toLowerCase().endsWith(".pdf") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Millerstown PDF URL is outside native upload path.");
  }

  return url.href;
}

function parseInventoryPage(raw: string): string {
  const clean = verifyOwnerPage(raw, INVENTORY_URL);
  const titles = [...clean.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/giu)];
  const headings = [...clean.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu)];

  if (
    titles.length !== 1 ||
    plain(titles[0]?.[1] ?? "") !== "Vehicles on Premises" ||
    headings.length !== 1 ||
    plain(headings[0]?.[1] ?? "") !== "Vehicles on Premises"
  ) {
    throw new Error("Millerstown Vehicles on Premises heading/title changed.");
  }

  const links = [...clean.matchAll(/<a\b[^>]*>/giu)].flatMap(([tag]) => {
    const href = htmlAttribute(tag, "href");

    return href !== null && /\.pdf(?:[?#]|$)/iu.test(decodeAmp(href)) ? [parsePdfUrl(href)] : [];
  });

  const pdfUrl = links[0];

  if (links.length !== 1 || pdfUrl === undefined) {
    throw new Error("Millerstown expected exactly one published PDF link.");
  }

  const frames = [...clean.matchAll(/<iframe\b[^>]*>/giu)];
  const src = htmlAttribute(frames[0]?.[0] ?? "", "src");
  const viewer = src === null ? null : URL.parse(decodeAmp(src), INVENTORY_URL);

  if (
    frames.length !== 1 ||
    viewer === null ||
    viewer.hostname !== "docs.google.com" ||
    viewer.pathname !== "/viewer" ||
    viewer.username ||
    viewer.password ||
    viewer.searchParams.getAll("url").length !== 1 ||
    viewer.searchParams.get("url") !== pdfUrl
  ) {
    throw new Error("Millerstown embedded Google Docs viewer differs from published PDF.");
  }

  return pdfUrl;
}

type Atom =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "name"; readonly value: string }
  | { readonly kind: "string"; readonly value: Uint8Array };

type Token =
  | Atom
  | {
      readonly kind: "array";
      readonly value: readonly Extract<Atom, { readonly kind: "number" | "string" }>[];
    }
  | { readonly kind: "mark"; readonly value: string }
  | { readonly kind: "operator"; readonly value: string };

interface PdfTextObject {
  readonly font: string;
  readonly size: number;
  readonly charSpacing: number;
  readonly matrix: readonly number[];
  readonly text: string;
  readonly codes: readonly number[];
  readonly adjustment: number;
}

const GRAPHICS_OPS = new Set([
  "BMC",
  "BDC",
  "EMC",
  "q",
  "Q",
  "re",
  "W*",
  "n",
  "gs",
  "rg",
  "m",
  "l",
  "h",
  "f*",
  "g",
  "G",
  "w",
  "J",
  "j",
  "S",
]);

const GRAPHICS_ARITY = new Map<string, number>([
  ["re", 4],
  ["rg", 3],
  ["m", 2],
  ["l", 2],
  ["g", 1],
  ["G", 1],
  ["w", 1],
  ["J", 1],
  ["j", 1],
]);

function* lexContentStream(source: string): Generator<Token> {
  let offset = 0;
  const isWs = (ch: string) => [0, 9, 10, 12, 13, 32].includes(ch.charCodeAt(0));
  const isDelim = (ch: string) => isWs(ch) || "()<>[]{}/%".includes(ch);
  const numRe = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;

  function fail(msg: string): never {
    throw new Error(`Millerstown PDF content: ${msg}`);
  }

  const numeric = (raw: string) => {
    const val = Number(raw);

    if (!Number.isFinite(val)) fail("non-finite numeric token");

    return val;
  };

  const skip = () => {
    while (offset < source.length) {
      if (isWs(source.charAt(offset))) offset += 1;
      else if (source.charAt(offset) === "%") {
        while (offset < source.length && !/[\r\n]/u.test(source.charAt(offset))) offset += 1;
      } else break;
    }
  };

  const readLiteral = (): Uint8Array => {
    offset += 1;
    let depth = 1;
    const out: number[] = [];

    while (offset < source.length) {
      let ch = source.charAt(offset);
      offset += 1;

      if (ch === "\\") {
        if (offset >= source.length) fail("unterminated escape");
        ch = source.charAt(offset);
        offset += 1;

        if (/[0-7]/u.test(ch)) {
          let oct = ch;

          while (oct.length < 3 && /[0-7]/u.test(source.charAt(offset))) {
            oct += source.charAt(offset);
            offset += 1;
          }

          out.push(Number.parseInt(oct, 8) % 256);
        } else if (ch === "\r" || ch === "\n") {
          if (ch === "\r" && source.charAt(offset) === "\n") offset += 1;
        } else {
          const esc = new Map<string, number>([
            ["n", 10],
            ["r", 13],
            ["t", 9],
            ["b", 8],
            ["f", 12],
          ]);

          out.push(esc.get(ch) ?? ch.charCodeAt(0));
        }
      } else if (ch === "(") {
        depth += 1;
        out.push(40);
      } else if (ch === ")") {
        depth -= 1;

        if (depth === 0) return Uint8Array.from(out);
        out.push(41);
      } else if (ch === "\r") {
        if (source.charAt(offset) === "\n") offset += 1;
        out.push(10);
      } else {
        out.push(ch.charCodeAt(0));
      }
    }

    return fail("unterminated literal string");
  };

  const bare = (): string => {
    const start = offset;

    while (offset < source.length && !isDelim(source.charAt(offset))) offset += 1;

    if (start === offset) fail(`unexpected delimiter at byte ${offset}`);

    return source.slice(start, offset);
  };

  while (offset < source.length) {
    skip();

    if (offset >= source.length) break;
    const ch = source.charAt(offset);

    if (ch === "(") yield { kind: "string", value: readLiteral() };
    else if (ch === "/") {
      offset += 1;
      yield {
        kind: "name",
        value: bare().replace(/#([\da-f]{2})/giu, (_m, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        ),
      };
    } else if (ch === "[") {
      offset += 1;
      const arr: Extract<Atom, { readonly kind: "number" | "string" }>[] = [];

      for (;;) {
        skip();

        if (offset >= source.length) fail("unterminated TJ array");

        if (source.charAt(offset) === "]") {
          offset += 1;
          break;
        }

        if (source.charAt(offset) === "(") arr.push({ kind: "string", value: readLiteral() });
        else {
          const raw = bare();

          if (!numRe.test(raw)) fail("TJ accepts only strings and numeric kerning");
          arr.push({ kind: "number", value: numeric(raw) });
        }
      }

      yield { kind: "array", value: arr };
    } else if (
      source.slice(offset, offset + 2) === "<<" ||
      source.slice(offset, offset + 2) === ">>"
    ) {
      yield { kind: "mark", value: source.slice(offset, offset + 2) };
      offset += 2;
    } else {
      const raw = bare();
      yield numRe.test(raw)
        ? { kind: "number", value: numeric(raw) }
        : { kind: "operator", value: raw };
    }
  }
}

interface TextGraphicsState {
  readonly font: string | null;
  readonly size: number | null;
  readonly charSpacing: number;
}

function readPageTextObjects(
  source: string,
  graphicsStates: ReadonlySet<string>,
): readonly PdfTextObject[] {
  const result: PdfTextObject[] = [];

  let state: TextGraphicsState = {
    font: null,
    size: null,
    charSpacing: 0,
  };

  const saved: TextGraphicsState[] = [];

  let text: {
    matrix: readonly number[] | null;
    fontSet: boolean;
    spacingSet: boolean;
    shown: boolean;
  } | null = null;

  let operands: Token[] = [];
  let markedContent = 0;

  function fail(msg: string): never {
    throw new Error(`Millerstown PDF content: ${msg}`);
  }

  for (const token of lexContentStream(source)) {
    if (token.kind !== "operator") {
      operands.push(token);
      continue;
    }

    const op = token.value;
    const nums = operands.flatMap((v) => (v.kind === "number" ? [v.value] : []));

    if (op === "BT") {
      if (text !== null || operands.length > 0) fail("nested or malformed BT");
      text = { matrix: null, fontSet: false, spacingSet: false, shown: false };
    } else if (op === "ET") {
      if (text === null || operands.length > 0 || !text.shown) fail("incomplete or unexpected ET");
      text = null;
    } else if (text !== null) {
      const first = operands[0];
      const num0 = nums[0];

      if (
        op === "Tf" &&
        operands.length === 2 &&
        first?.kind === "name" &&
        num0 !== undefined &&
        !text.fontSet &&
        !text.shown
      ) {
        text.fontSet = true;
        state = { ...state, font: first.value, size: num0 };
      } else if (
        op === "Tc" &&
        operands.length === 1 &&
        num0 !== undefined &&
        !text.spacingSet &&
        !text.shown
      ) {
        text.spacingSet = true;
        state = { ...state, charSpacing: num0 };
      } else if (
        op === "Tm" &&
        operands.length === 6 &&
        nums.length === 6 &&
        text.matrix === null
      ) {
        text.matrix = nums;
      } else if (
        op === "TJ" &&
        operands.length === 1 &&
        first?.kind === "array" &&
        !text.shown &&
        state.font !== null &&
        state.size !== null &&
        text.matrix !== null
      ) {
        text.shown = true;
        const codes = first.value.flatMap((a) => (a.kind === "string" ? [...a.value] : []));
        result.push({
          font: state.font,
          size: state.size,
          charSpacing: state.charSpacing,
          matrix: text.matrix,
          text: WIN1252.decode(Uint8Array.from(codes)),
          codes,
          adjustment: first.value.reduce((s, a) => (a.kind === "number" ? s + a.value : s), 0),
        });

        if (result.length > 100_000) fail("text-object count exceeds 100000");
      } else if ((op === "g" || op === "G") && operands.length === 1 && nums.length === 1) {
        // Text color does not change cell values.
      } else if (
        op === "gs" &&
        operands.length === 1 &&
        first?.kind === "name" &&
        graphicsStates.has(first.value)
      ) {
        // Verified opaque graphics state.
      } else {
        fail(`unsupported or repeated text operator ${op}`);
      }
    } else {
      if (!GRAPHICS_OPS.has(op)) fail(`unsupported operator ${op} outside text`);
      const expectedArity = GRAPHICS_ARITY.get(op);
      const first = operands[0];

      if (expectedArity !== undefined) {
        if (operands.length !== expectedArity || nums.length !== expectedArity) {
          fail(`malformed graphics operator ${op}`);
        }
      } else if (op === "gs") {
        if (operands.length !== 1 || first?.kind !== "name" || !graphicsStates.has(first.value)) {
          fail("unknown or malformed graphics state");
        }
      } else if (op === "BMC") {
        if (operands.length !== 1 || first?.kind !== "name") fail("malformed BMC");
        markedContent += 1;
      } else if (op === "BDC") {
        const [, open, key, id, close] = operands;

        if (
          operands.length !== 5 ||
          first?.kind !== "name" ||
          open?.kind !== "mark" ||
          open.value !== "<<" ||
          key?.kind !== "name" ||
          key.value !== "MCID" ||
          id?.kind !== "number" ||
          !Number.isSafeInteger(id.value) ||
          id.value < 0 ||
          close?.kind !== "mark" ||
          close.value !== ">>"
        ) {
          fail("malformed BDC");
        }

        markedContent += 1;
      } else {
        if (operands.length > 0) fail(`unexpected operands for ${op}`);

        if (op === "q") saved.push(state);

        if (op === "Q") {
          const prev = saved.pop();

          if (prev === undefined) fail("unbalanced graphics state");
          state = prev;
        }

        if (op === "EMC") {
          markedContent -= 1;

          if (markedContent < 0) fail("unbalanced marked content");
        }
      }
    }

    operands = [];
  }

  if (text !== null || operands.length > 0 || saved.length > 0 || markedContent > 0) {
    fail("unconsumed or unterminated page content");
  }

  return result;
}

function cellColumn(
  obj: PdfTextObject,
  x: number,
  font: Engine.PdfFontWidths,
  scope: string,
): Column | undefined {
  const left = COLUMNS.find(([start]) => Math.abs(start - x) < LAYOUT.startTolerance);

  if (left !== undefined) return left[1];

  if (!/^\d[\d.]*$/u.test(obj.text)) return undefined;

  let advance = 0;

  for (const code of obj.codes) {
    const idx = code - font.firstChar;
    const width = font.widths[idx];

    if (idx < 0 || width === undefined) {
      throw new Error(`Millerstown PDF ${scope} shows code ${code} without declared width.`);
    }

    advance += (width / 1000) * obj.size + obj.charSpacing;
  }

  advance -= (obj.adjustment / 1000) * obj.size;

  const next = COLUMNS.findIndex(
    ([start]) =>
      Math.abs(start - LAYOUT.rightAlignedGap - (x + advance)) < LAYOUT.rightAlignedTolerance,
  );

  const owner = COLUMNS[next - 1];

  return owner !== undefined && owner[0] < x ? owner[1] : undefined;
}

function parseMillerstownPdfRows(bytes: Uint8Array): readonly MillerstownRow[] {
  const pages = Engine.readBoundedPdfPages(bytes, {
    maxInputBytes: 8 * 1024 * 1024,
    maxPages: 128,
    expectedMediaBox: [0, 0, 792, 612],
  });

  const rowsOut: MillerstownRow[] = [];
  let headers = 0;
  let lastTextPage: { readonly page: number; readonly rows: number } | null = null;

  for (const page of pages) {
    const scope = `page ${page.pageNumber}`;
    const objects = readPageTextObjects(page.contentLatin1, page.graphicsStates);

    if (objects.length === 0) {
      if (lastTextPage === null) {
        throw new Error(`Millerstown PDF ${scope} is blank before any inventory page.`);
      }

      continue;
    }

    if (lastTextPage !== null && lastTextPage.page !== page.pageNumber - 1) {
      throw new Error(`Millerstown PDF ${scope} has inventory after a blank page.`);
    }

    if (lastTextPage !== null && lastTextPage.rows !== LAYOUT.rowsPerPage) {
      throw new Error(`Millerstown PDF page ${page.pageNumber - 1} is partial before last page.`);
    }

    const rowMap = new Map<number, Partial<Record<Column, string>>>();

    for (const obj of objects) {
      const [a, b, c, d, x, y] = obj.matrix;
      const font = page.fonts.get(obj.font);

      if (
        x === undefined ||
        y === undefined ||
        font === undefined ||
        obj.size !== LAYOUT.fontSize ||
        a !== 1 ||
        b !== 0 ||
        c !== 0 ||
        d !== 1
      ) {
        throw new Error(`Millerstown PDF ${scope} has unsupported body text font or transform.`);
      }

      const rowIdx = Math.round((LAYOUT.firstBaseline - y) / LAYOUT.rowPitch);

      if (
        rowIdx < 0 ||
        rowIdx >= LAYOUT.rowsPerPage ||
        Math.abs(LAYOUT.firstBaseline - rowIdx * LAYOUT.rowPitch - y) >= LAYOUT.baselineTolerance
      ) {
        throw new Error(`Millerstown PDF ${scope} has off-grid text at y=${y}.`);
      }

      const col = cellColumn(obj, x, font, scope);

      if (col === undefined) {
        throw new Error(`Millerstown PDF ${scope} has unassigned text at x=${x}.`);
      }

      const cells = rowMap.get(rowIdx) ?? {};

      if (cells[col] !== undefined) {
        throw new Error(`Millerstown PDF ${scope} duplicates column ${col} in row ${rowIdx + 1}.`);
      }

      cells[col] = obj.text;
      rowMap.set(rowIdx, cells);
    }

    if (![...rowMap.keys()].every((r) => r < rowMap.size)) {
      throw new Error(`Millerstown PDF ${scope} has a missing interior row.`);
    }

    lastTextPage = { page: page.pageNumber, rows: rowMap.size };

    for (let r = 0; r < rowMap.size; r += 1) {
      const cells = rowMap.get(r) ?? {};

      const row: MillerstownRow = {
        stock: cells.stock ?? "",
        vin: cells.vin ?? "",
        type: cells.type ?? "",
        make: cells.make ?? "",
        model: cells.model ?? "",
        year: cells.year ?? "",
        color: cells.color ?? "",
        trim: cells.trim ?? "",
        engine: cells.engine ?? "",
        transmission: cells.transmission ?? "",
        style: cells.style ?? "",
      };

      if (JSON.stringify(row) === JSON.stringify(HEADER_ROW)) {
        headers += 1;
        continue;
      }

      rowsOut.push(row);

      if (rowsOut.length > 10_000) throw new Error("Millerstown PDF row count exceeds 10,000.");
    }
  }

  if (headers !== 1) {
    throw new Error(`Millerstown PDF expected exactly one header row, found ${headers}.`);
  }

  return rowsOut;
}

function optionalField(raw: string): string | null {
  const value = raw.trim();

  return value.length === 0 || /^n\/a$/iu.test(value) ? null : value;
}

export const MILLERSTOWN_SOURCE: Engine.SourceDefinition<MillerstownRow> = {
  source: "millerstown",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "millerstown-pdf",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 1_600, reason: "Millerstown 1.6s serial request spacing." },
      maxBodyBytes: {
        value: 8 * 1024 * 1024,
        reason: "Millerstown Excel-exported PDF inventory approaches 4 MiB (3.9 MiB observed).",
      },
    },
  },
  start: () => ({
    pages: [
      {
        key: "millerstown:root",
        kind: "owner-guard",
        url: ROOT_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: undefined,
  }),
  read(page, body) {
    if (page.key === "millerstown:root") {
      const clean = verifyOwnerPage(body.body, ROOT_URL);

      if (!plain(clean).includes("We are a self-service salvage yard")) {
        return {
          yardGuardFailure: {
            yardCode: CODE,
            reason: "owner-or-config-changed",
            detail: "Millerstown native self-service scope changed.",
          },
        };
      }

      const links = [...clean.matchAll(/<a\b[^>]*>/giu)].map(([tag]) => htmlAttribute(tag, "href"));

      if (
        !links.some(
          (href) => href !== null && URL.parse(decodeAmp(href), ROOT_URL)?.href === INVENTORY_URL,
        )
      ) {
        return {
          yardGuardFailure: {
            yardCode: CODE,
            reason: "owner-or-config-changed",
            detail: "Millerstown root page missing /vehicles-on-premises/ link.",
          },
        };
      }

      return {
        next: [
          {
            key: "millerstown:inventory",
            kind: "directory",
            url: INVENTORY_URL,
            expectedMime: "text/html",
            followRedirects: false,
            yardCode: CODE,
          },
        ],
      };
    }

    if (page.key === "millerstown:inventory") {
      const pdfUrl = parseInventoryPage(body.body);

      return {
        next: [
          {
            key: "millerstown:pdf",
            kind: "listing",
            url: pdfUrl,
            expectedMime: "application/pdf",
            followRedirects: false,
            yardCode: CODE,
          },
        ],
      };
    }

    const bytes = Engine.PageBody.readBytes(body);
    const records = parseMillerstownPdfRows(bytes);

    // Quarantine VINs printed on rows whose raw fields differ.
    const sigByVin = new Map<string, string | null>();

    for (const r of records) {
      const vin = Engine.inventoryVin(r.vin, r.year);

      if (vin === null) continue;
      const sig = JSON.stringify(r);
      const prev = sigByVin.get(vin);
      sigByVin.set(vin, prev === undefined ? sig : prev === sig ? prev : null);
    }

    const cars: Engine.RawRowObservation<MillerstownRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (const [idx, row] of records.entries()) {
      const vin = Engine.inventoryVin(row.vin, row.year);

      if (vin !== null && sigByVin.get(vin) === null) {
        rejected.push({
          yardCode: CODE,
          vin,
          reason: "Conflicting duplicate VIN across PDF rows.",
          context: { stockNumber: optionalField(row.stock) },
        });
        continue;
      }

      cars.push({ yardCode: CODE, identityKey: vin ?? `row-${idx}`, row });
    }

    return { cars, rejected };
  },
  toVehicle(row, yard) {
    const vin = Engine.inventoryVin(row.vin, row.year);

    const year =
      /^\d{4}$/u.test(row.year) && Number(row.year) >= 1886 && Number(row.year) <= 2100
        ? Number(row.year)
        : null;

    const make = Engine.normalizeCanonicalMake(row.make);
    const model = row.model.trim();

    if (
      vin === null ||
      year === null ||
      make.length === 0 ||
      /^(?:unknown|other|n\/a)$/iu.test(make) ||
      model.length === 0 ||
      /^(?:unknown|other|n\/a)$/iu.test(model)
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid native VIN." : "Invalid year, make, or model.",
        vin ?? undefined,
        { stockNumber: optionalField(row.stock) },
      );
    }

    return Engine.VehicleResult.accepted({
      source: "millerstown",
      vin,
      year,
      make,
      model,
      color: Engine.normalizeCanonicalColor(optionalField(row.color)),
      stockNumber: optionalField(row.stock),
      imageUrl: null,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: optionalField(row.engine),
      trim: optionalField(row.trim),
      transmission: optionalField(row.transmission),
    });
  },
};
