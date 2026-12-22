import { z } from "zod";
import { htmlDiagnosticSummary } from "./html-diagnostics";

export const CfpickandpayRecordSchema = z
  .object({
    year: z.string(),
    make: z.string(),
    model: z.string(),
    color: z.string(),
    engine: z.string(),
    row: z.string(),
    arrived: z.string(),
    vin: z.string(),
  })
  .strict();

export type CfpickandpayRecord = z.infer<typeof CfpickandpayRecordSchema>;

const EXPECTED_HEADERS = [
  "year",
  "make",
  "model",
  "color",
  "engine",
  "row",
  "arrival date",
  "vin",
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

export function parseCfpickandpayInventoryHtml(
  html: string,
): CfpickandpayRecord[] {
  const tableMatch =
    /<table\b[^>]*\bid=["']vehicles["'][^>]*>([\s\S]*?)<\/table>/i.exec(html);
  if (!tableMatch?.[1]) {
    throw new Error(
      `Central Florida Pick & Pay inventory page lost expected <table id="vehicles"> (${htmlDiagnosticSummary(html)})`,
    );
  }
  const tableHtml = tableMatch[1];

  const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/i.exec(tableHtml);
  if (!theadMatch?.[1]) {
    throw new Error(
      `Central Florida Pick & Pay inventory table lost <thead> (${htmlDiagnosticSummary(html)})`,
    );
  }

  const headers = [
    ...theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi),
  ].map((match) => stripTags(match[1] ?? "").toLowerCase());

  if (
    headers.length !== EXPECTED_HEADERS.length ||
    EXPECTED_HEADERS.some((expected, idx) => headers[idx] !== expected)
  ) {
    throw new Error(
      `Central Florida Pick & Pay inventory table columns changed (expected ${EXPECTED_HEADERS.join(", ")}; found ${headers.join(", ")})`,
    );
  }

  const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i.exec(tableHtml);
  if (tbodyMatch?.[1] === undefined) {
    throw new Error(
      `Central Florida Pick & Pay inventory table lost <tbody> (${htmlDiagnosticSummary(html)})`,
    );
  }

  const rowMatches = [
    ...tbodyMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi),
  ];
  if (rowMatches.length === 0) {
    throw new Error(
      `Central Florida Pick & Pay inventory table returned zero rows (${htmlDiagnosticSummary(html)})`,
    );
  }

  return rowMatches.map((match, index) => {
    const cells = [
      ...(match[1] ?? "").matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi),
    ].map((cell) => stripTags(cell[1] ?? ""));

    if (cells.length !== EXPECTED_HEADERS.length) {
      throw new Error(
        `Central Florida Pick & Pay inventory row ${index + 1} returned ${cells.length} cells; expected ${EXPECTED_HEADERS.length}`,
      );
    }

    return CfpickandpayRecordSchema.parse({
      year: cells[0] ?? "",
      make: cells[1] ?? "",
      model: cells[2] ?? "",
      color: cells[3] ?? "",
      engine: cells[4] ?? "",
      row: cells[5] ?? "",
      arrived: cells[6] ?? "",
      vin: (cells[7] ?? "").toUpperCase(),
    });
  });
}
