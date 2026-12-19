import { z } from "zod";
import {
  WELLER_PAGE_SIZE,
  wellerImageUrl,
  wellerListingUrl,
} from "./weller-yard-metadata";

export const WellerRecordSchema = z
  .object({
    id: z.string().regex(/^\d+$/),
    url: z.string().url(),
    imageUrl: z.string().url().nullable(),
    dateAdded: z.string(),
    year: z.string(),
    make: z.string(),
    model: z.string(),
    vin: z.string(),
    color: z.string().nullable().default(null),
    engine: z.string().nullable().default(null),
    transmission: z.string().nullable().default(null),
  })
  .strict();

export type WellerRecord = z.infer<typeof WellerRecordSchema>;

export interface WellerCatalogPage {
  readonly page: number;
  readonly total: number;
  readonly records: WellerRecord[];
}

const AjaxEnvelopeSchema = z.object({
  content: z.string(),
  number: z.number().int().min(1),
});

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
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

function readOptionalSpecCell(block: string, category: string): string | null {
  const pattern = new RegExp(
    `<tr\\s+class=['"]listing_category_${category}['"]\\s*>\\s*<td\\s+class=['"]option\\s+(?:primary|secondary)['"]\\s*>[\\s\\S]*?<\\/td>\\s*<td\\s+class=['"]spec['"]\\s*>([\\s\\S]*?)<\\/td>\\s*<\\/tr>`,
    "i",
  );
  const match = pattern.exec(block);
  if (!match || match[1] === undefined) return null;
  const decoded = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, " "));
  return decoded.length > 0 ? decoded : null;
}

function readSpecCell(block: string, category: string): string {
  const value = readOptionalSpecCell(block, category);
  if (value === null) {
    throw new Error(`Missing Weller listing spec cell ${category}`);
  }
  return value;
}

function parseListingBlock(block: string): WellerRecord {
  const idMatch = /\bdata-listing=["'](\d+)["']/i.exec(block);
  if (!idMatch?.[1]) {
    throw new Error("Missing Weller data-listing identifier");
  }
  const hrefMatch = /<a\s+class=["']inventory["']\s+href=["']([^"']+)["']/i.exec(
    block,
  );
  const url = hrefMatch?.[1] ? wellerListingUrl(hrefMatch[1]) : null;
  if (!url) {
    throw new Error(
      `Invalid or missing Weller listing URL for listing ${idMatch[1]}`,
    );
  }

  const imgMatch =
    /<img\b[^>]*\bsrc=["']([^"']*)["'][^>]*\bclass=["'][^"']*\bpreview\b[^"']*["']|<img\b[^>]*\bclass=["'][^"']*\bpreview\b[^"']*["'][^>]*\bsrc=["']([^"']*)["']/i.exec(
      block,
    );
  const rawImg = imgMatch?.[1] ?? imgMatch?.[2] ?? "";
  const imageUrl = wellerImageUrl(rawImg);

  return WellerRecordSchema.parse({
    id: idMatch[1],
    url,
    imageUrl,
    dateAdded: readSpecCell(block, "date-added"),
    year: readSpecCell(block, "year"),
    make: readSpecCell(block, "make"),
    model: readSpecCell(block, "model"),
    vin: readSpecCell(block, "vin-number").toUpperCase(),
    color: readOptionalSpecCell(block, "exterior-color"),
    engine: readOptionalSpecCell(block, "engine"),
    transmission: readOptionalSpecCell(block, "transmission"),
  });
}

export function parseWellerAjaxPage(
  rawJson: string,
  page: number,
): WellerCatalogPage {
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(`Invalid Weller page number ${String(page)}`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch (cause) {
    throw new Error(
      `Weller admin-ajax page ${page} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const envelope = AjaxEnvelopeSchema.safeParse(parsedJson);
  if (!envelope.success) {
    throw new Error(
      `Weller admin-ajax page ${page} lost expected { content, number } envelope: ${envelope.error.message}`,
    );
  }

  const total = envelope.data.number;
  const lastPage = Math.ceil(total / WELLER_PAGE_SIZE);
  if (page > lastPage) {
    throw new Error(
      `Weller requested page ${page} exceeds total pages ${lastPage} (number=${total})`,
    );
  }

  const parts = envelope.data.content.split(/<div\s+class="inventory\b/i);
  const blocks = parts.slice(1);
  const expectedCount =
    page < lastPage
      ? WELLER_PAGE_SIZE
      : total - (lastPage - 1) * WELLER_PAGE_SIZE;

  if (blocks.length !== expectedCount) {
    throw new Error(
      `Weller page ${page} returned ${blocks.length} listing cards; expected ${expectedCount} (number=${total})`,
    );
  }

  const records = blocks.map(parseListingBlock);
  return { page, total, records };
}
