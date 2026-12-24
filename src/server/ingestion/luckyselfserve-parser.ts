import { z } from "zod";
import {
  LUCKYSELFSERVE_PAGE_SIZE,
  luckyselfserveImageUrl,
  luckyselfserveListingUrl,
} from "./luckyselfserve-yard-metadata";

export const LuckyselfserveRecordSchema = z
  .object({
    id: z.string().regex(/^\d+$/),
    url: z.string().url(),
    imageUrl: z.string().url().nullable(),
    dateAdded: z.string().nullable(),
    year: z.string().nullable(),
    make: z.string().nullable(),
    model: z.string().nullable(),
    vin: z.string().nullable(),
    color: z.string().nullable().default(null),
    engine: z.string().nullable().default(null),
    transmission: z.string().nullable().default(null),
  })
  .strict();

export type LuckyselfserveRecord = z.infer<typeof LuckyselfserveRecordSchema>;

export interface LuckyselfserveCatalogPage {
  readonly page: number;
  readonly total: number;
  readonly records: LuckyselfserveRecord[];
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

function extractPreviewImageUrl(block: string): string | null {
  const imgTagPattern = /<img\b[^>]*\bclass=["'][^"']*\bpreview\b[^"']*["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = imgTagPattern.exec(block)) !== null) {
    const tag = match[0];
    const dataSrc = /\bdata-src=["']([^"']+)["']/i.exec(tag)?.[1];
    if (dataSrc) {
      const url = luckyselfserveImageUrl(dataSrc);
      if (url) return url;
    }
    const src = /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1];
    if (src) {
      const url = luckyselfserveImageUrl(src);
      if (url) return url;
    }
  }
  return null;
}

function parseListingBlock(block: string): LuckyselfserveRecord {
  const idMatch = /\bdata-listing=["'](\d+)["']/i.exec(block);
  if (!idMatch?.[1]) {
    throw new Error("Missing Lucky's Self Serve data-listing identifier");
  }
  const hrefMatch = /<a\s+class=["']inventory["']\s+href=["']([^"']+)["']/i.exec(
    block,
  );
  const url = hrefMatch?.[1] ? luckyselfserveListingUrl(hrefMatch[1]) : null;
  if (!url) {
    throw new Error(
      `Invalid or missing Lucky's Self Serve listing URL for listing ${idMatch[1]}`,
    );
  }

  const rawVin = readOptionalSpecCell(block, "vin-number");

  return LuckyselfserveRecordSchema.parse({
    id: idMatch[1],
    url,
    imageUrl: extractPreviewImageUrl(block),
    dateAdded: readOptionalSpecCell(block, "date-added"),
    year: readOptionalSpecCell(block, "year"),
    make: readOptionalSpecCell(block, "make"),
    model: readOptionalSpecCell(block, "model"),
    vin: rawVin ? rawVin.toUpperCase() : null,
    color: readOptionalSpecCell(block, "exterior-color"),
    engine: readOptionalSpecCell(block, "engine"),
    transmission: readOptionalSpecCell(block, "transmission"),
  });
}

export function parseLuckyselfserveAjaxPage(
  rawJson: string,
  page: number,
): LuckyselfserveCatalogPage {
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(`Invalid Lucky's Self Serve page number ${String(page)}`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch (cause) {
    throw new Error(
      `Lucky's Self Serve admin-ajax page ${page} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const envelope = AjaxEnvelopeSchema.safeParse(parsedJson);
  if (!envelope.success) {
    throw new Error(
      `Lucky's Self Serve admin-ajax page ${page} lost expected { content, number } envelope: ${envelope.error.message}`,
    );
  }

  const total = envelope.data.number;
  const lastPage = Math.ceil(total / LUCKYSELFSERVE_PAGE_SIZE);
  if (page > lastPage) {
    throw new Error(
      `Lucky's Self Serve requested page ${page} exceeds total pages ${lastPage} (number=${total})`,
    );
  }

  const parts = envelope.data.content.split(/<div\s+class="inventory\b/i);
  const blocks = parts.slice(1);
  const expectedCount =
    page < lastPage
      ? LUCKYSELFSERVE_PAGE_SIZE
      : total - (lastPage - 1) * LUCKYSELFSERVE_PAGE_SIZE;

  if (blocks.length !== expectedCount) {
    throw new Error(
      `Lucky's Self Serve page ${page} returned ${blocks.length} listing cards; expected ${expectedCount} (number=${total})`,
    );
  }

  const records = blocks.map(parseListingBlock);
  return { page, total, records };
}
