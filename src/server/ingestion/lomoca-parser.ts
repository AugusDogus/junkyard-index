import { z } from "zod";
import {
  LOMOCA_PAGE_SIZE,
  lomocaImageUrl,
  lomocaListingUrl,
} from "./lomoca-yard-metadata";

export const LomocaRecordSchema = z
  .object({
    id: z.string().regex(/^\d+$/),
    url: z.string().url(),
    imageUrl: z.string().url().nullable(),
    title: z.string().min(1).max(200),
    stockNumber: z.string().max(80).nullable(),
    vin: z.string().max(80).nullable(),
  })
  .strict();

export type LomocaRecord = z.infer<typeof LomocaRecordSchema>;

export interface LomocaCatalogPage {
  readonly page: number;
  readonly total: number;
  readonly records: LomocaRecord[];
}

const SearchItemSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  html: z.string().min(1),
});

const SearchEnvelopeSchema = z.object({
  offset: z.union([z.number().int().min(1), z.string().regex(/^\d+$/)]),
  total: z.union([z.number().int().min(1), z.string().regex(/^\d+$/)]),
  perPage: z.union([z.number().int().min(1), z.string().regex(/^\d+$/)]),
  items: z.array(SearchItemSchema),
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

export function parseLomocaRestNonce(html: string): string {
  const match = /"restNonce"\s*:\s*"([a-f0-9]{6,64})"/i.exec(html);
  if (!match?.[1]) {
    throw new Error(
      "Lomoca /trucks/ page did not contain a valid public restNonce token",
    );
  }
  return match[1];
}

function readSpecValue(cardHtml: string, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<li\\s+class=["']specs__item["'][^>]*data-label=["']${escaped}["'][^>]*>[\\s\\S]*?<div>\\s*<span>[\\s\\S]*?<\\/span>\\s*<\\/div>\\s*<div>([\\s\\S]*?)<\\/div>\\s*<\\/li>`,
    "i",
  );
  const match = pattern.exec(cardHtml);
  if (!match || match[1] === undefined) return null;
  const decoded = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, " "));
  return decoded.length > 0 ? decoded : null;
}

function extractCardPhotoUrl(cardHtml: string): string | null {
  // Prefer the 640px card thumbnail in data-srcset from the first <picture>.
  const firstPicture = /<picture>([\s\S]*?)<\/picture>/i.exec(cardHtml)?.[1];
  const scope = firstPicture ?? cardHtml;

  const dataSrcsets = [
    ...scope.matchAll(/\bdata-srcset=["']([^"']+)["']/gi),
  ].map((m) => m[1] ?? "");

  // Prefer 640px wide webp/jpg image first, then any non-10x valid uploads image.
  for (const candidate of dataSrcsets) {
    const firstUrl = candidate.trim().split(/\s+/)[0] ?? "";
    if (/640x\d+\.(?:webp|jpe?g|png)$/i.test(firstUrl)) {
      const valid = lomocaImageUrl(firstUrl);
      if (valid) return valid;
    }
  }
  for (const candidate of dataSrcsets) {
    const firstUrl = candidate.trim().split(/\s+/)[0] ?? "";
    const valid = lomocaImageUrl(firstUrl);
    if (valid) return valid;
  }

  const dataSrc = /\bdata-src=["']([^"']+)["']/i.exec(scope)?.[1];
  if (dataSrc) {
    const valid = lomocaImageUrl(dataSrc);
    if (valid) return valid;
  }
  return null;
}

function parseCardItem(id: string, cardHtml: string): LomocaRecord {
  const hrefMatch = /<a\s+href=["']([^"']+)["'][^>]*class=["'][^"']*\btruck-card\b[^"']*["']/i.exec(
    cardHtml,
  );
  const url = hrefMatch?.[1] ? lomocaListingUrl(hrefMatch[1]) : null;
  if (!url) {
    throw new Error(
      `Invalid or missing Lomoca truck-card URL for listing ${id}`,
    );
  }

  const titleMatch = /<span\s+class=["']heading__heading["'][^>]*>([\s\S]*?)<\/span>/i.exec(
    cardHtml,
  );
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, " "))
    : "";
  if (!title) {
    throw new Error(`Missing Lomoca truck-card heading for listing ${id}`);
  }

  const rawVin = readSpecValue(cardHtml, "VIN");
  const stockNumber = readSpecValue(cardHtml, "Stock #");

  return LomocaRecordSchema.parse({
    id,
    url,
    imageUrl: extractCardPhotoUrl(cardHtml),
    title,
    stockNumber,
    vin: rawVin ? rawVin.trim() : null,
  });
}

export function parseLomocaSearchPage(
  rawJson: string,
  page: number,
): LomocaCatalogPage {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (cause) {
    throw new Error(
      `Lomoca page ${page} returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const envelope = SearchEnvelopeSchema.parse(decoded);
  const offset = Number(envelope.offset);
  const total = Number(envelope.total);
  const perPage = Number(envelope.perPage);

  if (offset !== page) {
    throw new Error(
      `Lomoca page ${page} returned mismatched offset ${offset}`,
    );
  }
  if (perPage !== LOMOCA_PAGE_SIZE) {
    throw new Error(
      `Lomoca page ${page} returned unexpected perPage ${perPage}; expected ${LOMOCA_PAGE_SIZE}`,
    );
  }

  const totalPages = Math.ceil(total / LOMOCA_PAGE_SIZE);
  if (page > totalPages) {
    throw new Error(
      `Lomoca page ${page} exceeds totalPages ${totalPages} for total ${total}`,
    );
  }

  const expectedCount =
    page < totalPages
      ? LOMOCA_PAGE_SIZE
      : total - (totalPages - 1) * LOMOCA_PAGE_SIZE;

  if (envelope.items.length !== expectedCount) {
    throw new Error(
      `Lomoca page ${page} returned ${envelope.items.length} truck cards; expected ${expectedCount} (total=${total})`,
    );
  }

  const seenIds = new Set<string>();
  const records: LomocaRecord[] = [];
  for (const item of envelope.items) {
    const id = String(item.id);
    if (seenIds.has(id)) {
      throw new Error(`Lomoca page ${page} repeated listing id ${id}`);
    }
    seenIds.add(id);
    records.push(parseCardItem(id, item.html));
  }

  return {
    page,
    total,
    records,
  };
}
