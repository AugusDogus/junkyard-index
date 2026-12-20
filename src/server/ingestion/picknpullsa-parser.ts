import { z } from "zod";
import { htmlDiagnosticSummary } from "./html-diagnostics";
import { PICKNPULLSA_PAGE_SIZE } from "./picknpullsa-yard-metadata";

export const PicknpullsaRecordSchema = z
  .object({
    year: z.string(),
    make: z.string(),
    model: z.string(),
    color: z.string(),
    stock: z.string(),
    vin: z.string(),
    engine: z.string(),
    row: z.string(),
    arrival: z.string(),
  })
  .strict();

export type PicknpullsaRecord = z.infer<typeof PicknpullsaRecordSchema>;

export interface PicknpullsaCatalogPage {
  readonly page: number;
  readonly totalPages: number;
  readonly records: PicknpullsaRecord[];
}

const REQUIRED_HEADERS = [
  "year",
  "make",
  "model",
  "color",
  "stock #",
  "vin",
  "engine",
  "row",
  "arrival",
] as const;

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "));
}

function parseRow(
  rowHtml: string,
  page: number,
  index: number,
): PicknpullsaRecord {
  const cells = new Map<string, string>();
  for (const match of rowHtml.matchAll(
    /<td\b[^>]*\bdata-l=["']([^"']+)["'][^>]*>([\s\S]*?)<\/td>/gi,
  )) {
    const label = match[1]?.trim().toLowerCase();
    const rawValue = match[2];
    if (label && rawValue !== undefined) {
      cells.set(label, stripTags(rawValue));
    }
  }

  for (const required of REQUIRED_HEADERS) {
    if (!cells.has(required)) {
      throw new Error(
        `Pick-N-Pull San Antonio page ${page} row ${index + 1} is missing required cell "${required}"`,
      );
    }
  }

  return PicknpullsaRecordSchema.parse({
    year: cells.get("year") ?? "",
    make: cells.get("make") ?? "",
    model: cells.get("model") ?? "",
    color: cells.get("color") ?? "",
    stock: cells.get("stock #") ?? "",
    vin: (cells.get("vin") ?? "").toUpperCase(),
    engine: cells.get("engine") ?? "",
    row: cells.get("row") ?? "",
    arrival: cells.get("arrival") ?? "",
  });
}

export function parsePicknpullsaInventoryPage(
  html: string,
  page: number,
): PicknpullsaCatalogPage {
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(
      `Invalid Pick-N-Pull San Antonio page number ${String(page)}`,
    );
  }

  const tableMatch =
    /<table\b[^>]*\bclass=["'][^"']*\binv-table\b[^"']*["'][^>]*>([\s\S]*?)<\/table>/i.exec(
      html,
    );
  if (!tableMatch?.[1]) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} lost expected <table class="inv-table"> (${htmlDiagnosticSummary(html)})`,
    );
  }
  const tableHtml = tableMatch[1];

  const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/i.exec(tableHtml);
  if (!theadMatch?.[1]) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} lost table <thead> (${htmlDiagnosticSummary(html)})`,
    );
  }
  const headers = [
    ...theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi),
  ].map((m) =>
    stripTags(m[1] ?? "")
      .replace(/[↕↑↓]/g, "")
      .trim()
      .toLowerCase(),
  );
  for (const required of REQUIRED_HEADERS) {
    if (!headers.includes(required)) {
      throw new Error(
        `Pick-N-Pull San Antonio page ${page} lost expected table column "${required}" (found: ${headers.join(", ")})`,
      );
    }
  }

  const pagerMatch =
    /<nav\b[^>]*\bclass=["'][^"']*\bpager\b[^"']*["'][^>]*>[\s\S]*?Page\s+(\d+)\s+of\s+(\d+)[\s\S]*?<\/nav>/i.exec(
      html,
    );
  if (!pagerMatch?.[1] || !pagerMatch[2]) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} lost expected pagination nav (${htmlDiagnosticSummary(html)})`,
    );
  }
  const reportedPage = Number.parseInt(pagerMatch[1], 10);
  const totalPages = Number.parseInt(pagerMatch[2], 10);
  if (
    reportedPage !== page ||
    !Number.isInteger(totalPages) ||
    totalPages < 1
  ) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} reported Page ${reportedPage} of ${totalPages}`,
    );
  }
  if (page > totalPages) {
    throw new Error(
      `Pick-N-Pull San Antonio requested page ${page} exceeds totalPages ${totalPages}`,
    );
  }

  const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i.exec(tableHtml);
  if (tbodyMatch?.[1] === undefined) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} lost table <tbody> (${htmlDiagnosticSummary(html)})`,
    );
  }

  const rowMatches = [
    ...tbodyMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi),
  ];
  const records = rowMatches.map((match, idx) =>
    parseRow(match[1] ?? "", page, idx),
  );

  if (page < totalPages && records.length !== PICKNPULLSA_PAGE_SIZE) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} of ${totalPages} returned ${records.length} rows; expected ${PICKNPULLSA_PAGE_SIZE}`,
    );
  }
  if (
    page === totalPages &&
    (records.length < 1 || records.length > PICKNPULLSA_PAGE_SIZE)
  ) {
    throw new Error(
      `Pick-N-Pull San Antonio final page ${page} of ${totalPages} returned ${records.length} rows; expected 1..${PICKNPULLSA_PAGE_SIZE}`,
    );
  }

  return { page, totalPages, records };
}
