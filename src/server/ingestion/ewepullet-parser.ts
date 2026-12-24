import { z } from "zod";
import {
  EWEPULLET_ORIGIN,
  EWEPULLET_PAGE_SIZE,
  EWEPULLET_URG_ID,
} from "./ewepullet-yard-metadata";
import { htmlDiagnosticSummary } from "./html-diagnostics";
import { inventoryHtmlAttribute } from "./inventory-html";

export const EwepulletRecordSchema = z
  .object({
    year: z.string().max(16),
    make: z.string().max(120),
    model: z.string().max(160),
    row: z.string().max(64),
    arrived: z.string().max(32),
    vin: z.string().max(64),
    stockNumber: z.string().max(64),
    freshSet: z.boolean(),
    imageUrl: z.string().max(512).nullable(),
  })
  .strict();

export type EwepulletRecord = z.infer<typeof EwepulletRecordSchema>;

export interface ParsedEwepulletPage {
  page: number;
  lastPage: number;
  hasNext: boolean;
  records: EwepulletRecord[];
}

const EXPECTED_HEADERS = [
  "image",
  "year",
  "make",
  "model",
  "row",
  "date",
  "vin",
  "stock #",
  "fresh set",
] as const;

const PHOTO_HOSTS = new Set([
  "www.nordstromsauto.com",
  "legacy.nordstromsauto.com",
]);

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&laquo;/gi, "«")
    .replace(/&raquo;/gi, "»")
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

function hasClass(tag: string, className: string): boolean {
  const value = inventoryHtmlAttribute(tag, "class");
  if (!value) return false;
  return value.split(/\s+/).includes(className);
}

function verifyFacilityScope(html: string, pageNumber: number): void {
  const scopeMatch =
    /\bvar\s+iisupullurgid\s*=\s*['"]([A-Z0-9]+)['"]\s*;/i.exec(html);
  if (scopeMatch?.[1]?.toUpperCase() !== EWEPULLET_URG_ID) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${pageNumber} missing expected iisupullurgid '${EWEPULLET_URG_ID}' (${htmlDiagnosticSummary(html)})`,
    );
  }
}

export function normalizeEwepulletPhotoUrl(cellHtml: string): string | null {
  const candidates: string[] = [];
  for (const [tag] of cellHtml.matchAll(/<a\b[^>]*>/gi)) {
    const href = inventoryHtmlAttribute(tag, "href");
    if (href) candidates.push(decodeHtmlEntities(href));
  }
  for (const [tag] of cellHtml.matchAll(/<img\b[^>]*>/gi)) {
    const dataSrc = inventoryHtmlAttribute(tag, "data-src");
    const src = inventoryHtmlAttribute(tag, "src");
    if (dataSrc) candidates.push(decodeHtmlEntities(dataSrc));
    if (src) candidates.push(decodeHtmlEntities(src));
  }

  for (const raw of candidates) {
    let url: URL;
    try {
      url = new URL(raw, EWEPULLET_ORIGIN);
    } catch {
      continue;
    }
    if (
      url.protocol !== "https:" ||
      !PHOTO_HOSTS.has(url.hostname.toLowerCase()) ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    ) {
      continue;
    }
    if (
      !/^\/carphotos\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+\.jpe?g$/i.test(
        url.pathname,
      )
    ) {
      continue;
    }
    return url.href;
  }

  return null;
}

function parsePagination(
  html: string,
  expectedPage: number,
  rowCount: number,
): { lastPage: number; hasNext: boolean } {
  const navMatches = [
    ...html.matchAll(/(<nav\b[^>]*>)([\s\S]*?)<\/nav>/gi),
  ].filter((match) => hasClass(match[1] ?? "", "iis-upull-pagination-wrapper"));

  if (navMatches.length === 0) {
    if (expectedPage === 1 && rowCount < EWEPULLET_PAGE_SIZE) {
      return { lastPage: 1, hasNext: false };
    }
    throw new Error(
      `Nordstrom's Ewe Pullet page ${expectedPage} lost pagination controls with ${rowCount} rows (${htmlDiagnosticSummary(html)})`,
    );
  }

  const parsedControls = navMatches.map((nav) => {
    const body = nav[2] ?? "";
    const items = [...body.matchAll(/(<li\b[^>]*>)([\s\S]*?)<\/li>/gi)];
    return items.map((item) => {
      const linkMatch = /(<a\b[^>]*>)([\s\S]*?)<\/a>/i.exec(item[2] ?? "");
      const href = linkMatch?.[1]
        ? inventoryHtmlAttribute(linkMatch[1], "href")
        : null;
      const decodedHref = href ? decodeHtmlEntities(href) : "";
      const url = decodedHref ? URL.parse(decodedHref, EWEPULLET_ORIGIN) : null;
      const pageParam = url?.searchParams.get("pagenum");
      const pageNum =
        pageParam && /^\d+$/.test(pageParam) ? Number(pageParam) : null;
      return {
        label: stripTags(linkMatch?.[2] ?? ""),
        page: pageNum,
        active: hasClass(item[1] ?? "", "active"),
      };
    });
  });

  if (
    parsedControls.length > 1 &&
    JSON.stringify(parsedControls[0]) !== JSON.stringify(parsedControls[1])
  ) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${expectedPage} top and bottom pagination controls disagree`,
    );
  }

  const links = parsedControls[0] ?? [];
  const numbered = links.filter((link) => /^\d+$/.test(link.label));
  const active = links.filter((link) => link.active);
  const next = links.filter((link) => /^next\b/i.test(link.label));

  if (
    numbered.length === 0 ||
    active.length !== 1 ||
    active[0]?.page !== expectedPage ||
    active[0]?.label !== String(expectedPage)
  ) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${expectedPage} pagination active indicator changed (${JSON.stringify(links)})`,
    );
  }

  const lastPage = Math.max(...numbered.map((link) => link.page ?? 0));
  if (lastPage < expectedPage) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${expectedPage} exceeds reported lastPage ${lastPage}`,
    );
  }

  const expectedHasNext = expectedPage < lastPage;
  if (next.length !== (expectedHasNext ? 1 : 0)) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${expectedPage} Next link mismatch (lastPage=${lastPage}, nextCount=${next.length})`,
    );
  }
  if (expectedHasNext && next[0]?.page !== expectedPage + 1) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${expectedPage} Next link targets unexpected page ${String(next[0]?.page)}`,
    );
  }

  return { lastPage, hasNext: expectedHasNext };
}

export function parseEwepulletInventoryHtml(
  html: string,
  pageNumber: number,
): ParsedEwepulletPage {
  verifyFacilityScope(html, pageNumber);

  const tableMatches = [
    ...html.matchAll(/(<table\b[^>]*>)([\s\S]*?)<\/table>/gi),
  ].filter((match) => hasClass(match[1] ?? "", "IISUpullTable"));

  if (tableMatches.length === 0) {
    if (/No\s+Results\s+Found/i.test(html)) {
      return {
        page: pageNumber,
        lastPage: 0,
        hasNext: false,
        records: [],
      };
    }
    throw new Error(
      `Nordstrom's Ewe Pullet page ${pageNumber} lost expected <table class="... IISUpullTable"> (${htmlDiagnosticSummary(html)})`,
    );
  }

  if (tableMatches.length !== 1 || tableMatches[0]?.[2] === undefined) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${pageNumber} returned ${tableMatches.length} IISUpullTable elements; expected 1`,
    );
  }

  const tableHtml = tableMatches[0][2];

  const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/i.exec(tableHtml);
  if (!theadMatch?.[1]) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${pageNumber} table lost <thead> (${htmlDiagnosticSummary(html)})`,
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
      `Nordstrom's Ewe Pullet page ${pageNumber} table columns changed (expected ${EXPECTED_HEADERS.join(", ")}; found ${headers.join(", ")})`,
    );
  }

  const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i.exec(tableHtml);
  if (tbodyMatch?.[1] === undefined) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${pageNumber} table lost <tbody> (${htmlDiagnosticSummary(html)})`,
    );
  }

  const rowMatches = [
    ...tbodyMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi),
  ];
  if (rowMatches.length === 0) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${pageNumber} table returned zero rows (${htmlDiagnosticSummary(html)})`,
    );
  }
  if (rowMatches.length > EWEPULLET_PAGE_SIZE) {
    throw new Error(
      `Nordstrom's Ewe Pullet page ${pageNumber} returned ${rowMatches.length} rows, exceeding page size ${EWEPULLET_PAGE_SIZE}`,
    );
  }

  const pagination = parsePagination(html, pageNumber, rowMatches.length);

  const records = rowMatches.map((match, index) => {
    const rowHtml = match[1] ?? "";
    const cells = [
      ...rowHtml.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi),
    ].map((cell) => cell[2] ?? "");

    if (cells.length !== EXPECTED_HEADERS.length) {
      throw new Error(
        `Nordstrom's Ewe Pullet page ${pageNumber} row ${index + 1} returned ${cells.length} cells; expected ${EXPECTED_HEADERS.length}`,
      );
    }

    return EwepulletRecordSchema.parse({
      year: stripTags(cells[1] ?? ""),
      make: stripTags(cells[2] ?? ""),
      model: stripTags(cells[3] ?? ""),
      row: stripTags(cells[4] ?? ""),
      arrived: stripTags(cells[5] ?? ""),
      vin: stripTags(cells[6] ?? "").toUpperCase(),
      stockNumber: stripTags(cells[7] ?? ""),
      freshSet: /fresh\s*set/i.test(stripTags(cells[8] ?? "")),
      imageUrl: normalizeEwepulletPhotoUrl(cells[0] ?? ""),
    });
  });

  return {
    page: pageNumber,
    lastPage: pagination.lastPage,
    hasNext: pagination.hasNext,
    records,
  };
}
