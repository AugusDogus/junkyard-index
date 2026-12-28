import { z } from "zod";
import { acepickapartImageUrl } from "./acepickapart-yard-metadata";

export const AcepickapartRecordSchema = z
  .object({
    stockNumber: z.string().min(1).max(64),
    year: z.number().int().nullable(),
    make: z.string().nullable(),
    model: z.string().nullable(),
    color: z.string().nullable(),
    engine: z.string().nullable(),
    transmission: z.string().nullable(),
    row: z.string().nullable(),
    availableDate: z.string().nullable(),
    imageUrl: z.string().nullable(),
    inYard: z.boolean(),
  })
  .strict();

export type AcepickapartRecord = z.infer<typeof AcepickapartRecordSchema>;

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

const MIN_MAKE_OPTIONS = 25;
const IN_YARD_ROW_PATTERN = /^\d+[A-Z]?$/i;

function safeCodePoint(code: number): string {
  if (!Number.isSafeInteger(code) || code < 0 || code > 0x10ffff) return "";
  return String.fromCodePoint(code);
}

function decodeEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec: string) =>
      safeCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      safeCodePoint(Number.parseInt(hex, 16)),
    );
}

function cleanCell(raw: string): string | null {
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, " ");
  const withoutTags = withoutComments.replace(/<[^>]*>/g, " ");
  const collapsed = decodeEntities(withoutTags).replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : null;
}

function parseYear(raw: string | null): number | null {
  if (!raw || !/^\d{4}$/.test(raw)) return null;
  const year = Number.parseInt(raw, 10);
  return Number.isInteger(year) ? year : null;
}

function parseUsDate(raw: string | null): string | null {
  if (!raw) return null;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const month = Number.parseInt(match[1], 10);
  const day = Number.parseInt(match[2], 10);
  const year = Number.parseInt(match[3], 10);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    year < 1990 ||
    year > 2100
  ) {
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
  const activeHtml = cellHtml.replace(/<!--[\s\S]*?-->/g, "");
  const dataImage = /data-image=["']([^"']+)["']/i.exec(activeHtml)?.[1];
  if (dataImage) {
    const resolved = acepickapartImageUrl(decodeEntities(dataImage));
    if (resolved) return resolved;
  }
  const srcImage = /\bsrc=["']([^"']+)["']/i.exec(activeHtml)?.[1];
  if (srcImage) {
    return acepickapartImageUrl(decodeEntities(srcImage));
  }
  return null;
}

function classifyRowStatus(
  rawRow: string | null,
  expectedMake: string,
  rowIndex: number,
): { readonly inYard: boolean; readonly row: string | null } {
  if (rawRow === null || /^NOT\s+IN$/i.test(rawRow)) {
    return { inYard: false, row: null };
  }
  if (IN_YARD_ROW_PATTERN.test(rawRow)) {
    return { inYard: true, row: rawRow };
  }
  throw new Error(
    `Ace Pick-A-Part ${expectedMake} row ${rowIndex} has unrecognized Row value "${rawRow}"`,
  );
}

export function parseAcepickapartMakes(html: string): string[] {
  if (!/<\/html>/i.test(html)) {
    throw new Error(
      "Ace Pick-A-Part makes page is truncated (missing </html>)",
    );
  }
  const selectMatch =
    /<select\b[^>]*\bid=["']search_make["'][^>]*>([\s\S]*?)<\/select>/i.exec(
      html,
    );
  if (!selectMatch?.[1]) {
    throw new Error(
      "Ace Pick-A-Part makes page is missing #search_make select",
    );
  }
  const seen = new Set<string>();
  const makes: string[] = [];
  for (const option of selectMatch[1].matchAll(
    /<option\b[^>]*\bvalue=["']([^"']*)["'][^>]*>/gi,
  )) {
    const value = decodeEntities(option[1] ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    makes.push(value);
  }
  if (makes.length < MIN_MAKE_OPTIONS) {
    throw new Error(
      `Ace Pick-A-Part makes dropdown has only ${makes.length} options; expected at least ${MIN_MAKE_OPTIONS}`,
    );
  }
  return makes;
}

export function parseAcepickapartMakeTable(
  html: string,
  expectedMake: string,
): AcepickapartRecord[] {
  const tableMatch = /<table\b[^>]*>([\s\S]*?)<\/table>/i.exec(html);
  if (!tableMatch?.[1]) {
    throw new Error(
      `Ace Pick-A-Part ${expectedMake} response is missing complete <table>...</table>`,
    );
  }
  const rows = [...tableMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const headerRow = rows[0]?.[1];
  if (!headerRow) {
    throw new Error(
      `Ace Pick-A-Part ${expectedMake} table is missing header row`,
    );
  }
  const headers = [
    ...headerRow.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),
  ].map((cell) => (cleanCell(cell[1] ?? "") ?? "").toUpperCase());
  if (
    headers.length !== EXPECTED_HEADERS.length ||
    EXPECTED_HEADERS.some((name, index) => headers[index] !== name)
  ) {
    throw new Error(
      `Ace Pick-A-Part ${expectedMake} table header mismatch: got [${headers.join(", ")}]`,
    );
  }

  const normalizedExpectedMake = expectedMake.trim().toUpperCase();
  const records: AcepickapartRecord[] = [];
  for (let i = 1; i < rows.length; i++) {
    const rowHtml = rows[i]?.[1] ?? "";
    const trimmedRow = rowHtml.replace(/<!--[\s\S]*?-->/g, "").trim();
    if (trimmedRow.length === 0) continue;

    const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(
      (cell) => cell[1] ?? "",
    );
    if (cells.length !== EXPECTED_HEADERS.length) {
      throw new Error(
        `Ace Pick-A-Part ${expectedMake} row ${i} has ${cells.length} cells; expected ${EXPECTED_HEADERS.length}`,
      );
    }

    const stockNumber = cleanCell(cells[8] ?? "");
    if (!stockNumber) {
      throw new Error(
        `Ace Pick-A-Part ${expectedMake} row ${i} is missing Stock #`,
      );
    }
    const parsedMake = cleanCell(cells[2] ?? "");
    if (!parsedMake || parsedMake.toUpperCase() !== normalizedExpectedMake) {
      throw new Error(
        `Ace Pick-A-Part ${expectedMake} row ${i} returned mismatched make "${parsedMake ?? ""}"`,
      );
    }

    const { inYard, row } = classifyRowStatus(
      cleanCell(cells[9] ?? ""),
      expectedMake,
      i,
    );

    records.push({
      stockNumber,
      year: parseYear(cleanCell(cells[1] ?? "")),
      make: parsedMake,
      model: cleanCell(cells[3] ?? ""),
      color: cleanCell(cells[4] ?? ""),
      engine: cleanCell(cells[6] ?? ""),
      transmission: cleanCell(cells[7] ?? ""),
      row,
      availableDate: parseUsDate(cleanCell(cells[10] ?? "")),
      imageUrl: extractFirstImageUrl(cells[0] ?? ""),
      inYard,
    });
  }

  if (records.length === 0) {
    throw new Error(
      `Ace Pick-A-Part ${expectedMake} table returned 0 rows for a listed make`,
    );
  }

  return records;
}
