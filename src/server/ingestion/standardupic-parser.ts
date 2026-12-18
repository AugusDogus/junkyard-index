import { parse as parseCsv } from "csv-parse/sync";
import { z } from "zod";
import { stripInventoryRawText } from "./inventory-html";
import { prattText } from "./pratt-html";

const text = z.string().max(300);

export const StandardupicRecordSchema = z
  .object({
    stock: text,
    year: text,
    make: text,
    model: text,
    color: text,
    row: text,
    status: text,
    dateCreated: text,
    lastUpdate: text,
    vin: text,
  })
  .strict();

export type StandardupicRecord = z.infer<typeof StandardupicRecordSchema>;

const REQUIRED_HEADERS = [
  "Stock #",
  "Year",
  "Make",
  "Model",
  "Row",
  "Date Created",
  "VIN / Part Type",
] as const;

export function parseStandardupicPage(raw: string): { csvUrl: string } {
  const html = stripInventoryRawText(raw);
  if (
    new TextEncoder().encode(raw).length > 4 * 1024 * 1024 ||
    [/<html\b/gi, /<body\b/gi, /<\/body\s*>/gi, /<\/html\s*>/gi].some(
      (pattern) => [...html.matchAll(pattern)].length !== 1,
    ) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html)
  )
    throw new Error(
      "Standard Auto Wreckers UPIC inventory HTML is oversized or incomplete",
    );

  const body = prattText(html);
  if (!body.includes("1216 Sewells Rd") || !body.includes("416-286-8686"))
    throw new Error(
      "Standard Auto Wreckers Toronto UPIC physical yard ownership changed",
    );

  const sheetMatches = [
    ...new Set(
      [
        ...raw.matchAll(
          /https:\/\/docs\.google\.com\/spreadsheets\/d\/e\/[A-Za-z0-9_-]+\/pub\?[^"'<>\s]+output=csv/g,
        ),
      ].map((match) => match[0].replaceAll("&amp;", "&")),
    ),
  ];

  if (sheetMatches.length !== 1 || !sheetMatches[0])
    throw new Error(
      "Standard Auto Wreckers published UPIC Google Sheets CSV URL is absent or ambiguous",
    );

  const parsed = URL.parse(sheetMatches[0]);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.hostname !== "docs.google.com" ||
    parsed.searchParams.get("output") !== "csv"
  )
    throw new Error(
      "Standard Auto Wreckers published UPIC CSV URL failed host/format verification",
    );

  return { csvUrl: parsed.href };
}

export function parseStandardupicCsv(raw: string): StandardupicRecord[] {
  if (new TextEncoder().encode(raw).length > 4 * 1024 * 1024)
    throw new Error("Standard Auto Wreckers UPIC CSV exceeds 4 MiB");

  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed)
    throw new Error("Standard Auto Wreckers UPIC CSV response is empty");

  const table = parseCsv(trimmed, {
    columns: false,
    skip_empty_lines: true,
    relax_column_count: false,
    trim: true,
  }) as unknown;

  if (!Array.isArray(table) || table.length < 2)
    throw new Error(
      "Standard Auto Wreckers UPIC CSV lacks header and donor rows",
    );

  const headerRow = table[0];
  if (
    !Array.isArray(headerRow) ||
    !headerRow.every((cell) => typeof cell === "string")
  )
    throw new Error("Standard Auto Wreckers UPIC CSV header row is malformed");

  const colIndex = new Map<string, number>();
  for (const [idx, header] of headerRow.entries()) {
    const normalized = header.trim();
    if (!colIndex.has(normalized)) colIndex.set(normalized, idx);
  }

  for (const required of REQUIRED_HEADERS) {
    if (!colIndex.has(required))
      throw new Error(
        `Standard Auto Wreckers UPIC CSV is missing required column ${JSON.stringify(required)}`,
      );
  }

  const getCell = (row: readonly unknown[], column: string): string => {
    const idx = colIndex.get(column);
    if (idx === undefined) return "";
    const value = row[idx];
    return typeof value === "string" ? value.trim() : "";
  };

  const records: StandardupicRecord[] = [];
  for (const row of table.slice(1)) {
    if (!Array.isArray(row))
      throw new Error("Standard Auto Wreckers UPIC CSV donor row is malformed");
    records.push(
      StandardupicRecordSchema.parse({
        stock: getCell(row, "Stock #"),
        year: getCell(row, "Year"),
        make: getCell(row, "Make"),
        model: getCell(row, "Model"),
        color: getCell(row, "Color"),
        row: getCell(row, "Row"),
        status: getCell(row, "Status"),
        dateCreated: getCell(row, "Date Created"),
        lastUpdate: getCell(row, "Last Update"),
        vin: getCell(row, "VIN / Part Type"),
      }),
    );
  }

  return records;
}
